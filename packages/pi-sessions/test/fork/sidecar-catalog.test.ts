import assert from "node:assert/strict";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { cwdDirName } from "../../src/paths.ts";
import {
  writeSidecar,
  type ArchiveSidecar,
} from "../../src/fork/archive-sidecar.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";

function sidecar(file: string, count: number): ArchiveSidecar {
  const stat = statSync(file);
  return {
    version: 1,
    id: "large",
    idPresent: true,
    idNegativeZero: false,
    name: null,
    cwd: "/project",
    parentSessionPath: null,
    parentPresent: false,
    firstEntryId: "m",
    firstMessage: "preview",
    created: "2025-01-01T00:00:00.000Z",
    modified: "2025-01-01T00:00:00.000Z",
    archivedAt: "2025-02-01T00:00:00.000Z",
    messageCount: count,
    jsonl: {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      dev: stat.dev,
      ino: stat.ino,
    },
  };
}

test("cold valid sidecar for a 200 MiB archive requires zero JSONL content opens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-large-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "large.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, "w");
    try {
      writeSync(
        fd,
        `${JSON.stringify({ type: "session", version: 3, id: "large", cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
      writeSync(
        fd,
        `${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "preview" } })}\n`,
      );
      const line = `${JSON.stringify({ type: "message", id: "later", message: { role: "user", content: "x".repeat(1024 * 1024) } })}\n`;
      for (let i = 0; i < 200; i++) writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
    assert.ok(statSync(file).size >= 200 * 1024 * 1024);
    writeSidecar(file, sidecar(file, 201));
    clearLiteCache();
    const fs = (await import("node:fs")).default,
      { syncBuiltinESMExports } = await import("node:module");
    const oldOpen = fs.openSync,
      oldAsync = fs.promises.open;
    let contentOpens = 0;
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      fs.openSync = ((path: import("node:fs").PathLike, ...args: unknown[]) => {
        if (String(path) === file) contentOpens++;
        return (oldOpen as Function)(path, ...args);
      }) as typeof fs.openSync;
      fs.promises.open = (async (
        path: import("node:fs").PathLike,
        ...args: unknown[]
      ) => {
        if (String(path) === file) contentOpens++;
        return (oldAsync as Function)(path, ...args);
      }) as typeof fs.promises.open;
      syncBuiltinESMExports();
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        archiveFilter: "archived",
      });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.info.messageCount, 201);
      assert.equal(rows[0]?.titleText, "preview");
      assert.equal(contentOpens, 0);
      assert.ok(events.some((e) => e.path === file && e.kind === "stat"));
      assert.equal(
        events.filter(
          (e) =>
            e.path === file &&
            (e.kind === "scan" ||
              e.kind === "readStart" ||
              e.kind === "firstEntry" ||
              e.kind === "header"),
        ).length,
        0,
      );
    } finally {
      fs.openSync = oldOpen;
      fs.promises.open = oldAsync;
      syncBuiltinESMExports();
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cold sidecar hit does not read JSONL even when its same-fingerprint bytes are corrupt", async () => {
  const { utimesSync, writeFileSync } = await import("node:fs"),
    dir = mkdtempSync(join(tmpdir(), "catalog-corrupt-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    const text = `${JSON.stringify({ type: "session", version: 3, id: "large", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "preview" } })}\n`;
    writeFileSync(file, text);
    const fixed = new Date("2024-01-01T00:00:00Z");
    utimesSync(file, fixed, fixed);
    writeSidecar(file, sidecar(file, 1));
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("current", "/project", { sources: ["archive"] }))
        .length,
      1,
    );
    writeFileSync(file, "!".repeat(Buffer.byteLength(text)));
    utimesSync(file, fixed, fixed);
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.titleText, "preview");
      assert.equal(
        events.filter(
          (e) =>
            e.path === file &&
            (e.kind === "scan" ||
              e.kind === "readStart" ||
              e.kind === "firstEntry" ||
              e.kind === "header"),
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

test("directory, metadata and JSONL capabilities degrade independently", async () => {
  const { setHostCapabilities } = await import(
      "../../src/fork/host-capabilities.ts"
    ),
    { rebuildSidecar } = await import("../../src/fork/archive-sidecar.ts"),
    { writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "catalog-capabilities-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      parent = join(dir, "sessions", slug, "parent.jsonl");
    mkdirSync(dirname(archive), { recursive: true });
    mkdirSync(dirname(live), { recursive: true });
    writeFileSync(
      parent,
      `${JSON.stringify({ type: "session", version: 3, id: "p", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "p" } })}\n`,
    );
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "id",
      cwd: "/project",
      timestamp: "2025-01-01",
      parentSession: parent,
    });
    for (const path of [archive, live])
      writeFileSync(
        path,
        `${header}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "text" } })}\n`,
      );
    assert.equal((await rebuildSidecar(archive)).status, "written");
    clearLiteCache();
    const events: ProbeEvent[] = [],
      warnings: string[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    try {
      let restore = setHostCapabilities({
        directory: true,
        metadata: true,
        jsonl: false,
      });
      try {
        const rows = await new SessionCatalog().load("current", "/project", {
          sources: ["archive"],
          archiveFilter: "archived",
          onWarning: (m) => warnings.push(m),
        });
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.relation, "subagent");
        assert.equal(
          events.filter(
            (e) =>
              [archive, live, parent].includes(e.path) &&
              (e.kind === "readStart" ||
                e.kind === "header" ||
                e.kind === "firstEntry" ||
                e.kind === "scan"),
          ).length,
          0,
        );
        assert.ok(warnings.length > 0);
      } finally {
        restore();
      }
      events.length = 0;
      warnings.length = 0;
      restore = setHostCapabilities({
        directory: true,
        metadata: false,
        jsonl: false,
      });
      try {
        assert.equal(
          (
            await new SessionCatalog().load("current", "/project", {
              sources: ["archive"],
              onWarning: (m) => warnings.push(m),
            })
          ).length,
          0,
        );
        assert.ok(warnings.length > 0);
        assert.equal(
          events.filter((e) => e.kind === "scan" || e.kind === "readStart")
            .length,
          0,
        );
      } finally {
        restore();
      }
      events.length = 0;
      restore = setHostCapabilities({
        directory: false,
        metadata: true,
        jsonl: false,
      });
      try {
        await assert.rejects(
          new SessionCatalog().load("current", "/project", {
            sources: ["archive"],
          }),
          /enumeration/,
        );
        assert.equal(events.filter((e) => e.kind === "readdir").length, 0);
      } finally {
        restore();
      }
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

test("an excluded archived parent is resolved from its sidecar without JSONL reads", async () => {
  const { rebuildSidecar } = await import("../../src/fork/archive-sidecar.ts"),
    { writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "catalog-parent-sidecar-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const parent = join(dir, "sessions-archive", "other", "p.jsonl"),
      child = join(dir, "sessions-archive", cwdDirName("/project"), "c.jsonl");
    for (const [file, id] of [
      [parent, "p"],
      [child, "c"],
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(file === child ? { parentSession: parent } : {}) })}\n${JSON.stringify({ type: "message", id: "shared", message: { role: "user", content: id } })}\n`,
      );
      assert.equal((await rebuildSidecar(file)).status, "written");
    }
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.relation, "fork");
      assert.equal(
        events.filter(
          (e) =>
            e.path === parent &&
            (e.kind === "header" ||
              e.kind === "firstEntry" ||
              e.kind === "scan" ||
              e.kind === "readStart"),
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

test("an archived parent sidecar's null first entry is known empty, while a missing field triggers bounded fallback", async () => {
  const { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { writeFileSync, readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "catalog-parent-null-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const parent = join(dir, "sessions-archive", "other", "p.jsonl"),
      child = join(dir, "sessions-archive", cwdDirName("/project"), "c.jsonl");
    for (const [file, id] of [
      [parent, "p"],
      [child, "c"],
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(file === child ? { parentSession: parent } : {}) })}\n`,
      );
      assert.equal((await rebuildSidecar(file)).status, "written");
    }
    clearLiteCache();
    let events: ProbeEvent[] = [];
    let stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows[0]?.relation, "fork");
      assert.equal(
        events.filter((e) => e.path === parent && e.kind === "firstEntry")
          .length,
        0,
      );
    } finally {
      stop();
    }
    const path = sidecarPath(parent),
      bad = JSON.parse(readFileSync(path, "utf8"));
    delete bad.firstEntryId;
    writeFileSync(path, JSON.stringify(bad));
    events = [];
    stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows[0]?.relation, "fork");
      assert.ok(
        events.some((e) => e.path === parent && e.kind === "firstEntry"),
      );
      assert.equal(
        events.filter((e) => e.path === parent && e.kind === "scan").length,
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

test("an archive file alias cold-loads the target's physical sidecar", async () => {
  const { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { writeFileSync, symlinkSync, existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "catalog-archive-alias-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions-archive", "B", "x.jsonl"),
      alias = join(dir, "sessions-archive", cwdDirName("/project"), "y.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    mkdirSync(dirname(alias), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    symlinkSync(file, alias);
    assert.equal((await rebuildSidecar(alias)).status, "written");
    assert.equal(sidecarPath(alias), join(dirname(file), "x.meta.json"));
    assert.equal(existsSync(join(dirname(alias), "y.meta.json")), false);
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.rawId, "id");
      assert.equal(
        events.filter(
          (e) =>
            (e.path === file || e.path === alias) &&
            (e.kind === "scan" ||
              e.kind === "readStart" ||
              e.kind === "header" ||
              e.kind === "firstEntry"),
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

test("mixed cached archives rebuild only missing, corrupt, invalid and stale sidecars", async () => {
  const { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { writeFileSync, readFileSync, utimesSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "mixed-sidecars-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project")),
      files = new Map<string, string>();
    mkdirSync(base, { recursive: true });
    for (const id of ["valid", "missing", "corrupt", "invalid", "stale"]) {
      const file = join(base, `${id}.jsonl`);
      files.set(id, file);
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: id } })}\n`,
      );
      assert.equal((await rebuildSidecar(file)).status, "written");
    }
    rmSync(sidecarPath(files.get("missing")!));
    writeFileSync(sidecarPath(files.get("corrupt")!), "{");
    const invalid = sidecarPath(files.get("invalid")!),
      data = JSON.parse(readFileSync(invalid, "utf8"));
    data.name = 42;
    writeFileSync(invalid, JSON.stringify(data));
    const changed = files.get("stale")!,
      date = new Date("2030-01-01T00:00:00Z");
    utimesSync(changed, date, date);
    clearLiteCache();
    const events: ProbeEvent[] = [],
      writes: string[] = [];
    const stop = setReadProbe((e) => events.push(e));
    const stopWrites = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install") writes.push(e.path);
    });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 5);
      const scans = events
        .filter((e) => e.kind === "scan")
        .map((e) => e.path)
        .sort();
      assert.deepEqual(
        scans,
        ["missing", "corrupt", "invalid", "stale"]
          .map((id) => files.get(id)!)
          .sort(),
      );
      assert.deepEqual(
        writes.sort(),
        ["missing", "corrupt", "invalid", "stale"]
          .map((id) => files.get(id)!)
          .sort(),
      );
      for (const file of files.values())
        assert.ok(
          (await import("../../src/fork/archive-sidecar.ts")).readSidecar(file),
        );
    } finally {
      stopWrites();
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cold sidecar records preserve raw ID types and remain searchable", async () => {
  const { writeFileSync } = await import("node:fs"),
    { rebuildSidecar } = await import("../../src/fork/archive-sidecar.ts"),
    { matchScore, parseQuery } = await import("../../src/search.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-raw-ids-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    const cases: [string, string, unknown][] = [
      ["missing", '"cwd":"/project"', undefined],
      ["null", '"id":null,"cwd":"/project"', null],
      ["number", '"id":7,"cwd":"/project"', 7],
      ["string", '"id":"7","cwd":"/project"', "7"],
      ["boolean", '"id":true,"cwd":"/project"', true],
      ["zero", '"id":-0,"cwd":"/project"', -0],
    ];
    for (const [name, fragment] of cases) {
      const file = join(base, `${name}.jsonl`);
      writeFileSync(
        file,
        `{"type":"session","version":3,${fragment},"timestamp":"2025-01-01"}\n`,
      );
      assert.equal((await rebuildSidecar(file)).status, "written");
    }
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, cases.length);
      for (const [name, , raw] of cases) {
        const row = rows.find((r) => r.info.path.endsWith(`${name}.jsonl`));
        assert.ok(row);
        assert.ok(Object.is(row.rawId, raw));
        assert.equal(typeof row.info.id, "string");
        assert.doesNotThrow(() => matchScore(row.info, parseQuery('"7"')));
      }
      assert.equal(
        events.filter(
          (e) =>
            e.kind === "scan" ||
            e.kind === "readStart" ||
            e.kind === "firstEntry",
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

test("unsupported ID and parent domains produce no row and no sidecar", async () => {
  const { writeFileSync, existsSync } = await import("node:fs"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-domain-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    const headers = [
      '{"type":"session","version":3,"id":{},"cwd":"/project","timestamp":"2025-01-01"}',
      '{"type":"session","version":3,"id":[1],"cwd":"/project","timestamp":"2025-01-01"}',
      '{"type":"session","version":3,"id":1e400,"cwd":"/project","timestamp":"2025-01-01"}',
      '{"type":"session","version":3,"id":"id","parentSession":42,"cwd":"/project","timestamp":"2025-01-01"}',
    ];
    for (const [i, header] of headers.entries())
      writeFileSync(join(base, `${i}.jsonl`), `${header}\n`);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(
        await new SessionCatalog().load("current", "/project", {
          sources: ["archive"],
        }),
        [],
      );
      for (let j = 0; j < headers.length; j++)
        assert.equal(existsSync(sidecarPath(join(base, `${j}.jsonl`))), false);
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catalog discards an archive row if its file identity changes during sidecar install", async () => {
  const { renameSync, symlinkSync, writeFileSync, readFileSync, utimesSync } =
      await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-install-race-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions-archive"),
      slug = cwdDirName("/project"),
      file = join(root, slug, "x.jsonl"),
      other = join(root, "other", "x.jsonl");
    for (const [path, id] of [
      [file, "old"],
      [other, "new"],
    ]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
      const fixed = new Date("2024-01-01T00:00:00Z");
      utimesSync(path, fixed, fixed);
    }
    const marker = join(dirname(other), "x.meta.json");
    writeFileSync(marker, "replacement marker");
    let switched = false;
    const stop = setGuardProbe((e) => {
      if (!switched && e.kind === "sidecar-before-install" && e.path === file) {
        switched = true;
        renameSync(dirname(file), `${dirname(file)}.old`);
        symlinkSync(dirname(other), dirname(file));
      }
    });
    try {
      const warnings: string[] = [];
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        onWarning: (message) => warnings.push(message),
      });
      assert.equal(switched, true);
      assert.deepEqual(rows, []);
      assert.ok(warnings.some((message) => message.includes("changed")));
      assert.equal(readFileSync(marker, "utf8"), "replacement marker");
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

test("an alias retargeted while reading metadata cannot publish the old sidecar as the new file", async () => {
  const { writeFileSync, symlinkSync, unlinkSync } = await import("node:fs"),
    { rebuildSidecar } = await import("../../src/fork/archive-sidecar.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "metadata-retarget-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions-archive"),
      a = join(root, cwdDirName("/project"), "alias.jsonl"),
      b = join(root, "B", "x.jsonl"),
      c = join(root, "C", "x.jsonl");
    for (const [file, id] of [
      [b, "old"],
      [c, "new"],
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
    }
    mkdirSync(dirname(a), { recursive: true });
    symlinkSync(b, a);
    assert.equal((await rebuildSidecar(a)).status, "written");
    clearLiteCache();
    let switched = false;
    const stop = setGuardProbe((e) => {
      if (
        !switched &&
        e.kind === "metadata-before-open" &&
        e.path.endsWith("x.meta.json")
      ) {
        switched = true;
        unlinkSync(a);
        symlinkSync(c, a);
      }
    });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(switched, true);
      assert.deepEqual(rows, []);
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

test("default and explicit catalog sources preserve the same trusted migrated archive date", async () => {
  const { writeFileSync, utimesSync } = await import("node:fs"),
    { loadSessions } = await import("../../src/sessions.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-legacy-date-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      root = join(dir, "sessions-archive"),
      file = join(root, slug, "x.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2023-01-01" })}\n`,
    );
    const fixed = new Date("2024-01-01T00:00:00Z");
    utimesSync(file, fixed, fixed);
    const index = JSON.stringify({
      [`${slug}/x.jsonl`]: { id: "id", archivedAt: "2025-01-01T00:00:00.000Z" },
    });
    writeFileSync(join(root, "index.json"), index);
    const implicit = await loadSessions("current", "/project");
    clearLiteCache();
    const explicit = await loadSessions("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(
      implicit[0]?.archiveDate.toISOString(),
      "2025-01-01T00:00:00.000Z",
    );
    assert.equal(
      explicit[0]?.archiveDate.toISOString(),
      "2025-01-01T00:00:00.000Z",
    );
    assert.equal(
      (await import("node:fs")).readFileSync(join(root, "index.json"), "utf8"),
      index,
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relation follows the recorded archived parent while the tree nests under its visible live twin", async () => {
  const { writeFileSync } = await import("node:fs"),
    { buildRows } = await import("../../src/sessions.ts"),
    { parseQuery } = await import("../../src/search.ts");
  const dir = mkdtempSync(join(tmpdir(), "dual-parent-select-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "parent.jsonl"),
      archived = join(dir, "sessions-archive", slug, "parent.jsonl"),
      child = join(dir, "sessions", slug, "child.jsonl");
    const seed = (file: string, id: string, entry: string, parent?: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(parent ? { parentSession: parent } : {}) })}\n${JSON.stringify({ type: "message", id: entry, message: { role: "user", content: id } })}\n`,
      );
    };
    seed(live, "parent", "live-entry");
    seed(archived, "parent", "archive-entry");
    seed(child, "child", "archive-entry", archived);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const active = await new SessionCatalog().load("all", "/project", {
        sources: ["live"],
        archiveFilter: "active",
      });
      assert.equal(active.find((r) => r.rawId === "child")?.relation, "fork");
      assert.equal(
        events.filter(
          (e) =>
            (e.kind === "scan" || e.kind === "readdir") &&
            e.path.includes("sessions-archive"),
        ).length,
        0,
      );
      const beforeRender = events.length;
      const activeRows = buildRows(active, {
        query: parseQuery(""),
        sort: "threaded",
        expand: new Set([live]),
      });
      assert.equal(
        activeRows.find((row) => row.record.rawId === "child")?.depth,
        1,
      );
      assert.equal(
        events
          .slice(beforeRender)
          .filter(
            (e) =>
              e.kind === "header" ||
              e.kind === "readStart" ||
              e.kind === "firstEntry",
          ).length,
        0,
      );
    } finally {
      stop();
    }
    const records = await new SessionCatalog().load("all", "/project");
    const parent = records.find((r) => r.rawId === "parent"),
      kid = records.find((r) => r.rawId === "child");
    assert.equal(parent?.info.path, live);
    assert.equal(kid?.relation, "fork");
    const rows = buildRows(records, {
      query: parseQuery(""),
      sort: "threaded",
      expand: new Set([live]),
    });
    assert.equal(rows.find((row) => row.record.rawId === "child")?.depth, 1);
    const active = await new SessionCatalog().load("all", "/project", {
      sources: ["live"],
      archiveFilter: "active",
    });
    assert.equal(active.find((r) => r.rawId === "child")?.relation, "fork");
    const activeRows = buildRows(active, {
      query: parseQuery(""),
      sort: "threaded",
      expand: new Set([live]),
    });
    assert.equal(
      activeRows.find((row) => row.record.rawId === "child")?.depth,
      1,
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("metadata swapped to a live JSONL symlink before open is rejected and rebuilt", async () => {
  const { writeFileSync, renameSync, symlinkSync, readFileSync } = await import(
      "node:fs"
    ),
    { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "metadata-open-race-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
        dir,
        "sessions-archive",
        cwdDirName("/project"),
        "x.jsonl",
      ),
      live = join(dir, "sessions", "other", "live.jsonl");
    for (const [p, id] of [
      [file, "archived"],
      [live, "live"],
    ]) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(
        p,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
    }
    assert.equal((await rebuildSidecar(file)).status, "written");
    const side = sidecarPath(file),
      before = readFileSync(live, "utf8");
    clearLiteCache();
    let switched = false;
    const stop = setGuardProbe((e) => {
      if (!switched && e.kind === "metadata-before-open" && e.path === side) {
        switched = true;
        renameSync(side, `${side}.saved`);
        symlinkSync(live, side);
      }
    });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(switched, true);
      assert.equal(rows[0]?.rawId, "archived");
      assert.equal(readFileSync(live, "utf8"), before);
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

test("an archive alias retargeted during rebuild publishes neither old summary nor new sidecar", async () => {
  const { writeFileSync, symlinkSync, unlinkSync, utimesSync, existsSync } =
    await import("node:fs");
  const { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-scan-retarget-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions-archive"),
      alias = join(root, cwdDirName("/project"), "alias.jsonl"),
      b = join(root, "B", "x.jsonl"),
      c = join(root, "C", "x.jsonl");
    for (const [file, id] of [
      [b, "old"],
      [c, "new"],
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "x".repeat(100000) } })}\n`,
      );
      const fixed = new Date("2024-01-01T00:00:00Z");
      utimesSync(file, fixed, fixed);
    }
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(b, alias);
    let swapped = false;
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
      readBlock: async (read) => {
        const n = await read();
        if (!swapped) {
          swapped = true;
          unlinkSync(alias);
          symlinkSync(c, alias);
        }
        return n;
      },
    });
    assert.equal(swapped, true);
    assert.deepEqual(rows, []);
    assert.equal(existsSync(sidecarPath(c)), false);
    assert.equal(existsSync(sidecarPath(b)), false);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory recorded as a parent is unavailable and is never content-opened", async () => {
  const { writeFileSync } = await import("node:fs"),
    { rebuildSidecar } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "parent-directory-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const parent = join(dir, "sessions-archive", "other", "parent.jsonl"),
      child = join(
        dir,
        "sessions-archive",
        cwdDirName("/project"),
        "child.jsonl",
      );
    mkdirSync(parent, { recursive: true });
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: parent })}\n`,
    );
    assert.equal((await rebuildSidecar(child)).status, "written");
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows[0]?.relation, "subagent");
      assert.equal(
        events.filter(
          (e) =>
            e.path === parent &&
            (e.kind === "readStart" ||
              e.kind === "firstEntry" ||
              e.kind === "header"),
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

test("ordinary sidecar installation failure keeps the catalog row visible", async () => {
  const { writeFileSync, existsSync } = await import("node:fs"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-install-fail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    const warnings: string[] = [];
    const stop = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && e.path === file)
        throw Error("write failure");
    });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        onWarning: (m) => warnings.push(m),
      });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.rawId, "id");
      assert.equal(existsSync(sidecarPath(file)), false);
      assert.deepEqual(warnings, []);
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

test("stale sidecar from post-install replacement cannot certify the new inode even if cleanup fails", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { readSidecar } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-cleanup-failure-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const unlink = fs.unlinkSync;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project")),
      file = join(base, "x.jsonl"),
      replacement = join(base, "replacement.tmp");
    mkdirSync(base, { recursive: true });
    for (const [path, id] of [
      [file, "old"],
      [replacement, "new"],
    ]) {
      fs.writeFileSync(
        path,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
      const fixed = new Date("2024-01-01T00:00:00Z");
      fs.utimesSync(path, fixed, fixed);
    }
    let swapped = false,
      cleanupFailed = false;
    const stop = setGuardProbe((e) => {
      if (!swapped && e.kind === "sidecar-before-install" && e.path === file) {
        swapped = true;
        fs.renameSync(file, `${file}.old`);
        fs.renameSync(replacement, file);
      }
    });
    fs.unlinkSync = ((path: import("node:fs").PathLike) => {
      if (
        String(path).includes("/proc/self/fd/") &&
        String(path).endsWith("x.meta.json")
      ) {
        cleanupFailed = true;
        throw Error("cleanup denied");
      }
      return unlink(path);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(swapped, true);
      assert.equal(cleanupFailed, true);
      assert.deepEqual(rows, []);
    } finally {
      stop();
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(readSidecar(file), undefined);
    const { execFileSync } = await import("node:child_process");
    const { pathToFileURL } = await import("node:url");
    const { resolve } = await import("node:path");
    const module = pathToFileURL(
      resolve(import.meta.dirname, "../../src/fork/session-catalog.ts"),
    ).href;
    const code = `import {SessionCatalog} from ${JSON.stringify(module)}; const rows=await new SessionCatalog().load("current","/project",{sources:["archive"]}); console.log(JSON.stringify(rows.map(r=>r.rawId)));`;
    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", code],
      { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" },
    );
    assert.deepEqual(JSON.parse(output), ["new"]);
    assert.equal(readSidecar(file)?.id, "new");
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archiving an aliased parent preserves nesting for alias and physical child pointers", async () => {
  const { writeFileSync, symlinkSync } = await import("node:fs"),
    { archiveSessionFile } = await import("../../src/archive.ts"),
    { buildRows } = await import("../../src/sessions.ts"),
    { parseQuery } = await import("../../src/search.ts");
  const dir = mkdtempSync(join(tmpdir(), "alias-parent-catalog-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const real = join(dir, "sessions", "real"),
      alias = join(dir, "sessions", "alias");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, alias);
    const parent = join(real, "p.jsonl"),
      selected = join(alias, "p.jsonl");
    for (const [file, id, parentPath] of [
      [parent, "parent", undefined],
      [join(real, "a.jsonl"), "a", selected],
      [join(real, "b.jsonl"), "b", parent],
    ])
      writeFileSync(
        file!,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(parentPath ? { parentSession: parentPath } : {}) })}\n${JSON.stringify({ type: "message", id: "shared", message: { role: "user", content: id } })}\n`,
      );
    const moved = archiveSessionFile(selected);
    assert.equal(moved.length, 3);
    assert.ok(moved.every((p) => p.includes("sessions-archive/real/")));
    clearLiteCache();
    const records = await new SessionCatalog().load("all", "/project", {
        sources: ["archive"],
      }),
      parentRow = records.find((r) => r.rawId === "parent");
    assert.ok(parentRow);
    const rows = buildRows(records, {
      query: parseQuery(""),
      sort: "threaded",
      expand: new Set([parentRow.info.path]),
    });
    for (const id of ["a", "b"]) {
      assert.equal(records.find((r) => r.rawId === id)?.relation, "fork");
      assert.equal(rows.find((r) => r.record.rawId === id)?.depth, 1);
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aliased archived parents retain nesting when the live root itself is a symlink", async () => {
  const { writeFileSync, symlinkSync } = await import("node:fs"),
    { archiveSessionFile } = await import("../../src/archive.ts"),
    { buildRows } = await import("../../src/sessions.ts"),
    { parseQuery } = await import("../../src/search.ts");
  const dir = mkdtempSync(join(tmpdir(), "alias-parent-catalog-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const physicalRoot = join(dir, "physical-live");
    mkdirSync(physicalRoot);
    symlinkSync(physicalRoot, join(dir, "sessions"));
    const real = join(dir, "sessions", "real"),
      alias = join(dir, "sessions", "alias");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, alias);
    const parent = join(real, "p.jsonl"),
      selected = join(alias, "p.jsonl");
    for (const [file, id, parentPath] of [
      [parent, "parent", undefined],
      [join(real, "a.jsonl"), "a", selected],
      [join(real, "b.jsonl"), "b", parent],
    ])
      writeFileSync(
        file!,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(parentPath ? { parentSession: parentPath } : {}) })}\n${JSON.stringify({ type: "message", id: "shared", message: { role: "user", content: id } })}\n`,
      );
    const moved = archiveSessionFile(selected);
    assert.equal(moved.length, 3);
    assert.ok(moved.every((p) => p.includes("sessions-archive/real/")));
    clearLiteCache();
    const records = await new SessionCatalog().load("all", "/project", {
        sources: ["archive"],
      }),
      parentRow = records.find((r) => r.rawId === "parent");
    assert.ok(parentRow);
    const rows = buildRows(records, {
      query: parseQuery(""),
      sort: "threaded",
      expand: new Set([parentRow.info.path]),
    });
    for (const id of ["a", "b"]) {
      assert.equal(records.find((r) => r.rawId === id)?.relation, "fork");
      assert.equal(rows.find((r) => r.record.rawId === id)?.depth, 1);
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stable retry with an unterminated malformed tail remains visible but uncertified", async () => {
  const { writeFileSync, appendFileSync, existsSync } = await import("node:fs"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-torn-retry-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    const text = `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`;
    writeFileSync(file, text);
    let appended = false;
    const catalog = new SessionCatalog();
    const rows = await catalog.load("current", "/project", {
      sources: ["archive"],
      readBlock: async (read) => {
        const n = await read();
        if (n > 0 && !appended) {
          appended = true;
          appendFileSync(file, '{"type":');
        }
        return n;
      },
    });
    assert.equal(rows.length, 1);
    assert.equal(existsSync(sidecarPath(file)), false);
    writeFileSync(file, text);
    const retry = await catalog.load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(retry.length, 1);
    assert.equal(existsSync(sidecarPath(file)), true);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new process leaves a torn tail visible but without a sidecar", async () => {
  const { writeFileSync, existsSync } = await import("node:fs"),
    { execFileSync } = await import("node:child_process"),
    { pathToFileURL } = await import("node:url"),
    { resolve } = await import("node:path"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "new-process-torn-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n{"type":`,
    );
    const module = pathToFileURL(
      resolve(import.meta.dirname, "../../src/fork/session-catalog.ts"),
    ).href;
    const code = `import {SessionCatalog} from ${JSON.stringify(module)}; const rows=await new SessionCatalog().load("current","/project",{sources:["archive"]}); console.log(JSON.stringify({count:rows.length,id:rows[0]?.rawId}));`;
    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", code],
      { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" },
    );
    assert.deepEqual(JSON.parse(output), { count: 1, id: "id" });
    assert.equal(existsSync(sidecarPath(file)), false);
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    const repaired = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", code],
      { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" },
    );
    assert.deepEqual(JSON.parse(repaired), { count: 1, id: "id" });
    assert.equal(existsSync(sidecarPath(file)), true);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two unstable scans preserve the visible archive row without certifying it", async () => {
  const { writeFileSync, appendFileSync, existsSync } = await import("node:fs"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-unstable-twice-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    let scans = 0,
      changedAt = 0;
    const stop = setReadProbe((e) => {
      if (e.path === file && e.kind === "scan") scans++;
    });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        readBlock: async (read) => {
          const n = await read();
          if (n > 0 && scans > changedAt) {
            changedAt = scans;
            appendFileSync(
              file,
              `${JSON.stringify({ type: "session_info", name: `n${scans}` })}\n`,
            );
          }
          return n;
        },
      });
      assert.equal(scans, 2);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.rawId, "id");
      assert.equal(existsSync(sidecarPath(file)), false);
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

test("catalog rebuilds invalid ID flag combinations despite matching fingerprints", async () => {
  const { writeFileSync, readFileSync } = await import("node:fs"),
    { rebuildSidecar, sidecarPath, readSidecar } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "sidecar-id-flags-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      '{"type":"session","version":3,"id":7,"cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    assert.equal((await rebuildSidecar(file)).status, "written");
    const path = sidecarPath(file),
      valid = JSON.parse(readFileSync(path, "utf8"));
    for (const bad of [
      { ...valid, idPresent: false },
      { ...valid, idNegativeZero: true },
      {
        ...valid,
        jsonl: { size: valid.jsonl.size, mtimeMs: valid.jsonl.mtimeMs },
      },
    ]) {
      writeFileSync(path, JSON.stringify(bad));
      clearLiteCache();
      const events: ProbeEvent[] = [];
      const stop = setReadProbe((e) => events.push(e));
      try {
        const rows = await new SessionCatalog().load("current", "/project", {
          sources: ["archive"],
        });
        assert.equal(rows[0]?.rawId, 7);
        assert.equal(
          events.filter((e) => e.path === file && e.kind === "scan").length,
          1,
        );
        assert.equal(readSidecar(file)?.id, 7);
      } finally {
        stop();
      }
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid dates hydrate through cold catalog and remain renderable", async () => {
  const { writeFileSync } = await import("node:fs"),
    { rebuildSidecar } = await import("../../src/fork/archive-sidecar.ts"),
    { buildRows } = await import("../../src/sessions.ts"),
    { parseQuery } = await import("../../src/search.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-invalid-date-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      '{"type":"session","version":3,"id":"id","cwd":"/project","timestamp":"bad"}\n{"type":"message","id":"m","message":{"role":"user","content":"hi","timestamp":8640000000000001}}\n',
    );
    assert.equal((await rebuildSidecar(file)).status, "written");
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 1);
      assert.ok(Number.isNaN(rows[0]!.info.created.getTime()));
      assert.ok(Number.isNaN(rows[0]!.info.modified.getTime()));
      assert.ok(Number.isFinite(rows[0]!.archiveDate.getTime()));
      assert.doesNotThrow(() =>
        buildRows(rows, {
          query: parseQuery(""),
          sort: "recent",
          expand: new Set(),
        }),
      );
      assert.equal(
        events.filter(
          (e) =>
            e.path === file && (e.kind === "scan" || e.kind === "readStart"),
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

test("an invalid requested parent sidecar rebuilds once and supplies relation metadata", async () => {
  const { writeFileSync, readFileSync } = await import("node:fs"),
    { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "requested-parent-rebuild-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project")),
      parent = join(base, "p.jsonl"),
      child = join(base, "c.jsonl");
    mkdirSync(base, { recursive: true });
    for (const [file, id] of [
      [parent, "parent"],
      [child, "child"],
    ]) {
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(file === child ? { parentSession: parent } : {}) })}\n`,
      );
      assert.equal((await rebuildSidecar(file)).status, "written");
    }
    const side = sidecarPath(parent),
      bad = JSON.parse(readFileSync(side, "utf8"));
    delete bad.firstEntryId;
    writeFileSync(side, JSON.stringify(bad));
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 2);
      assert.equal(rows.find((r) => r.rawId === "child")?.relation, "fork");
      assert.equal(
        events.filter((e) => e.path === parent && e.kind === "scan").length,
        1,
      );
      assert.equal(
        events.filter((e) => e.path === child && e.kind === "scan").length,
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

test("unsupported safe installation keeps the row and emits a single capability warning", async () => {
  const { writeFileSync, existsSync } = await import("node:fs"),
    { SidecarCapabilityError, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "install-capability-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    for (const id of ["a", "b"])
      writeFileSync(
        join(base, `${id}.jsonl`),
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
    const warnings: string[] = [];
    const stop = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install")
        throw new SidecarCapabilityError("unsupported");
    });
    try {
      const catalog = new SessionCatalog(),
        rows = await catalog.load("current", "/project", {
          sources: ["archive"],
          onWarning: (m) => warnings.push(m),
        });
      assert.equal(rows.length, 2);
      assert.equal(warnings.length, 1);
      for (const id of ["a", "b"])
        assert.equal(existsSync(sidecarPath(join(base, `${id}.jsonl`))), false);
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

test("metadata ancestor redirected to live before open never reads excluded content", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "metadata-ancestor-race-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const originalRead = fs.readFileSync;
  let forbiddenReads = 0;
  try {
    const slug = cwdDirName("/project"),
      folder = join(dir, "sessions-archive", slug),
      file = join(folder, "x.jsonl"),
      live = join(dir, "sessions", "live");
    mkdirSync(folder, { recursive: true });
    mkdirSync(live, { recursive: true });
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "archived", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    fs.writeFileSync(join(live, "x.meta.json"), "secret live content");
    assert.equal((await rebuildSidecar(file)).status, "written");
    const meta = sidecarPath(file);
    clearLiteCache();
    let swapped = false;
    const stop = setGuardProbe((e) => {
      if (!swapped && e.kind === "metadata-before-open" && e.path === meta) {
        swapped = true;
        fs.renameSync(folder, `${folder}.old`);
        fs.symlinkSync(live, folder);
      }
    });
    fs.readFileSync = ((
      path: import("node:fs").PathOrFileDescriptor,
      ...args: unknown[]
    ) => {
      if (typeof path === "number") {
        try {
          if (
            fs.realpathSync(`/proc/self/fd/${path}`) ===
            join(live, "x.meta.json")
          )
            forbiddenReads++;
        } catch {
          // A descriptor that has already closed cannot refer to the excluded file.
        }
      }
      return (originalRead as Function)(path, ...args);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(swapped, true);
      assert.deepEqual(rows, []);
      assert.equal(forbiddenReads, 0);
    } finally {
      stop();
      fs.readFileSync = originalRead;
      syncBuiltinESMExports();
    }
  } finally {
    fs.readFileSync = originalRead;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct archive FIFO is skipped without content open and ordinary neighbor loads", async () => {
  const fs = (await import("node:fs")).default,
    { spawnSync } = await import("node:child_process"),
    { syncBuiltinESMExports } = await import("node:module");
  const dir = mkdtempSync(join(tmpdir(), "catalog-direct-fifo-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const open = fs.openSync;
  let opens = 0;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project")),
      fifo = join(base, "stuck.jsonl");
    mkdirSync(base, { recursive: true });
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    fs.writeFileSync(
      join(base, "good.jsonl"),
      '{"type":"session","version":3,"id":"good","cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    fs.openSync = ((path: import("node:fs").PathLike, ...args: unknown[]) => {
      if (String(path) === fifo) opens++;
      return (open as Function)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.deepEqual(
        rows.map((r) => r.rawId),
        ["good"],
      );
      assert.equal(opens, 0);
    } finally {
      fs.openSync = open;
      syncBuiltinESMExports();
    }
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hard-linked archives have separate sidecars and cold metadata-only reads", async () => {
  const { writeFileSync, linkSync, existsSync } = await import("node:fs"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-hardlinks-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const a = join(dir, "sessions-archive", "A", "x.jsonl"),
      b = join(dir, "sessions-archive", "B", "y.jsonl");
    mkdirSync(dirname(a), { recursive: true });
    mkdirSync(dirname(b), { recursive: true });
    writeFileSync(
      a,
      '{"type":"session","version":3,"cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    linkSync(a, b);
    let rows = await new SessionCatalog().load("all", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows.length, 2);
    assert.notEqual(sidecarPath(a), sidecarPath(b));
    assert.ok(existsSync(sidecarPath(a)));
    assert.ok(existsSync(sidecarPath(b)));
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      rows = await new SessionCatalog().load("all", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 2);
      assert.equal(
        events.filter(
          (e) =>
            (e.path === a || e.path === b) &&
            ["scan", "readStart", "firstEntry", "header"].includes(e.kind),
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

test("legacy index symlink to live JSONL is never opened while archive metadata rebuilds", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module");
  const dir = mkdtempSync(join(tmpdir(), "index-symlink-catalog-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const open = fs.openSync;
  let forbidden = 0;
  try {
    const root = join(dir, "sessions-archive"),
      file = join(root, cwdDirName("/project"), "x.jsonl"),
      live = join(dir, "sessions", "live", "target.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    mkdirSync(dirname(live), { recursive: true });
    fs.writeFileSync(
      file,
      '{"type":"session","version":3,"id":"archive","cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    fs.writeFileSync(live, "unrelated live bytes");
    fs.symlinkSync(live, join(root, "index.json"));
    fs.openSync = ((path: import("node:fs").PathLike, ...args: unknown[]) => {
      if (String(path) === live || String(path) === join(root, "index.json"))
        forbidden++;
      return (open as Function)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows[0]?.rawId, "archive");
      assert.equal(forbidden, 0);
    } finally {
      fs.openSync = open;
      syncBuiltinESMExports();
    }
    assert.equal(fs.readFileSync(live, "utf8"), "unrelated live bytes");
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("complete short EOF headers establish live twins but oversized headers stay unknown", async () => {
  const { writeFileSync } = await import("node:fs"),
    { resolveResumeTarget } = await import("../../src/commands.ts");
  const dir = mkdtempSync(join(tmpdir(), "eof-header-twin-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archived = join(dir, "sessions-archive", slug, "x.jsonl");
    mkdirSync(dirname(live), { recursive: true });
    mkdirSync(dirname(archived), { recursive: true });
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "id",
      cwd: "/project",
      timestamp: "2025-01-01",
    });
    writeFileSync(live, header);
    writeFileSync(archived, header);
    const archiveOnly = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(archiveOnly.length, 1);
    assert.equal(resolveResumeTarget(archiveOnly[0]!).target, live);
    const hidden = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
      archiveFilter: "archived",
    });
    assert.equal(hidden.length, 0);
    writeFileSync(
      live,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
        padding: "x".repeat(5000),
      }),
    );
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const kept = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        archiveFilter: "archived",
      });
      assert.equal(kept.length, 1);
      assert.ok(events.some((e) => e.path === live && e.kind === "header"));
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

test("archive directory aliases and cross-tree file aliases are never enumerated or scanned", async () => {
  const { writeFileSync, symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "archive-link-policy-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const archive = join(dir, "sessions-archive"),
      live = join(dir, "sessions", "other"),
      slug = cwdDirName("/project"),
      base = join(archive, slug),
      liveFile = join(live, "x.jsonl");
    mkdirSync(live, { recursive: true });
    mkdirSync(base, { recursive: true });
    writeFileSync(
      liveFile,
      '{"type":"session","version":3,"id":"live","cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    symlinkSync(liveFile, join(base, "foreign.jsonl"));
    symlinkSync(live, join(archive, "outside"));
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("all", "/project", {
        sources: ["archive"],
      });
      assert.deepEqual(rows, []);
      assert.equal(
        events.filter(
          (e) =>
            e.path === liveFile ||
            e.path === join(base, "foreign.jsonl") ||
            e.path === join(archive, "outside"),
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

test("metadata-only capability skips an archive without sidecar without opening JSONL", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { setHostCapabilities } = await import(
      "../../src/fork/host-capabilities.ts"
    ),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "metadata-only-cold-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const open = fs.openSync,
    openAsync = fs.promises.open;
  let opens = 0;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      '{"type":"session","version":3,"id":"id","cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    const warnings: string[] = [];
    const restore = setHostCapabilities({
      directory: true,
      metadata: true,
      jsonl: false,
    });
    fs.openSync = ((p: import("node:fs").PathLike, ...args: unknown[]) => {
      if (String(p) === file) opens++;
      return (open as Function)(p, ...args);
    }) as typeof fs.openSync;
    fs.promises.open = (async (
      p: import("node:fs").PathLike,
      ...args: unknown[]
    ) => {
      if (String(p) === file) opens++;
      return (openAsync as Function)(p, ...args);
    }) as typeof fs.promises.open;
    syncBuiltinESMExports();
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        onWarning: (m) => warnings.push(m),
      });
      assert.deepEqual(rows, []);
      assert.equal(opens, 0);
      assert.equal(fs.existsSync(sidecarPath(file)), false);
      assert.equal(warnings.length, 1);
    } finally {
      restore();
      fs.openSync = open;
      fs.promises.open = openAsync;
      syncBuiltinESMExports();
    }
  } finally {
    fs.openSync = open;
    fs.promises.open = openAsync;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabled metadata and JSONL capabilities perform no metadata or content opens", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { setHostCapabilities } = await import(
      "../../src/fork/host-capabilities.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "no-capability-io-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const open = fs.openSync,
    openAsync = fs.promises.open;
  let forbidden = 0;
  try {
    const root = join(dir, "sessions-archive"),
      file = join(root, cwdDirName("/project"), "x.jsonl"),
      index = join(root, "index.json");
    mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      '{"type":"session","version":3,"id":"id","cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    assert.equal((await rebuildSidecar(file)).status, "written");
    fs.writeFileSync(index, "{}");
    clearLiteCache();
    const side = sidecarPath(file),
      prohibited = new Set([file, side, index]);
    fs.openSync = ((p: import("node:fs").PathLike, ...args: unknown[]) => {
      if (prohibited.has(String(p))) forbidden++;
      return (open as Function)(p, ...args);
    }) as typeof fs.openSync;
    fs.promises.open = (async (
      p: import("node:fs").PathLike,
      ...args: unknown[]
    ) => {
      if (prohibited.has(String(p))) forbidden++;
      return (openAsync as Function)(p, ...args);
    }) as typeof fs.promises.open;
    syncBuiltinESMExports();
    const restore = setHostCapabilities({
      directory: true,
      metadata: false,
      jsonl: false,
    });
    try {
      const warnings: string[] = [];
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        onWarning: (m) => warnings.push(m),
      });
      assert.deepEqual(rows, []);
      assert.equal(forbidden, 0);
      assert.equal(warnings.length, 1);
    } finally {
      restore();
      fs.openSync = open;
      fs.promises.open = openAsync;
      syncBuiltinESMExports();
    }
  } finally {
    fs.openSync = open;
    fs.promises.open = openAsync;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy index swapped to a live symlink at open cannot read the live file", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "index-open-race-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const open = fs.openSync;
  let forbidden = 0;
  try {
    const root = join(dir, "sessions-archive"),
      file = join(root, cwdDirName("/project"), "x.jsonl"),
      index = join(root, "index.json"),
      live = join(dir, "sessions", "other", "target.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    mkdirSync(dirname(live), { recursive: true });
    fs.writeFileSync(
      file,
      '{"type":"session","version":3,"id":"id","cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    fs.writeFileSync(index, "{}");
    fs.writeFileSync(live, "private live bytes");
    let swapped = false;
    const stop = setGuardProbe((e) => {
      if (!swapped && e.kind === "metadata-before-open" && e.path === index) {
        swapped = true;
        fs.renameSync(index, `${index}.old`);
        fs.symlinkSync(live, index);
      }
    });
    fs.openSync = ((p: import("node:fs").PathLike, ...args: unknown[]) => {
      if (String(p) === live) forbidden++;
      return (open as Function)(p, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(swapped, true);
      assert.equal(rows[0]?.rawId, "id");
      assert.equal(forbidden, 0);
      assert.equal(fs.readFileSync(live, "utf8"), "private live bytes");
    } finally {
      stop();
      fs.openSync = open;
      syncBuiltinESMExports();
    }
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a live child does not probe a requested archive parent before its later rebuild", async () => {
  const { readFileSync, writeFileSync } = await import("node:fs"),
    { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "parent-later-tree-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      parent = join(dir, "sessions-archive", slug, "p.jsonl"),
      child = join(dir, "sessions", slug, "c.jsonl");
    mkdirSync(dirname(parent), { recursive: true });
    mkdirSync(dirname(child), { recursive: true });
    const header = (id: string, extra: object = {}) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
        ...extra,
      }) + "\n";
    writeFileSync(parent, header("parent"));
    writeFileSync(child, header("child", { parentSession: parent }));
    assert.equal((await rebuildSidecar(parent)).status, "written");
    const side = sidecarPath(parent),
      metadata = JSON.parse(readFileSync(side, "utf8"));
    delete metadata.firstEntryId;
    writeFileSync(side, JSON.stringify(metadata));
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let observed = false;
    try {
      const rows = await new SessionCatalog().load("all", "/project", {
        onProgress: (partial) => {
          if (
            partial.some((r) => r.rawId === "child") &&
            !partial.some((r) => r.rawId === "parent")
          ) {
            observed = true;
            assert.equal(
              events.filter((e) => e.path === parent && e.kind === "firstEntry")
                .length,
              0,
            );
            assert.equal(
              events.filter((e) => e.path === parent && e.kind === "scan")
                .length,
              0,
            );
          }
        },
      });
      assert.equal(observed, true);
      assert.equal(rows.find((r) => r.rawId === "child")?.relation, "fork");
      assert.equal(
        events.filter((e) => e.path === parent && e.kind === "scan").length,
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

test("archived progress publishes probe each live twin header at most once per request", async () => {
  const { writeFileSync } = await import("node:fs");
  const { rebuildSidecarSync } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    dir = mkdtempSync(join(tmpdir(), "header-budget-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug),
      archive = join(dir, "sessions-archive", slug);
    mkdirSync(live, { recursive: true });
    mkdirSync(archive, { recursive: true });
    const twins: string[] = [];
    for (let i = 0; i < 36; i++) {
      const name = `${String(i).padStart(2, "0")}.jsonl`,
        a = join(archive, name),
        l = join(live, name);
      const header = (id: string) =>
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) + "\n";
      writeFileSync(a, header(`arch-${i}`));
      writeFileSync(l, header(`live-${i}`));
      assert.equal(rebuildSidecarSync(a).status, "written");
      twins.push(l);
    }
    clearLiteCache();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let progresses = 0;
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        archiveFilter: "archived",
        onProgress: () => {
          progresses++;
        },
      });
      assert.equal(rows.length, 36);
      assert.ok(progresses >= 2);
      for (const path of twins)
        assert.equal(
          events.filter((e) => e.kind === "header" && e.path === path).length,
          1,
          path,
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

test("active nesting finds a visible directory-alias twin of an unmigrated header-only archive parent", async () => {
  const fs = (await import("node:fs")).default,
    { buildRows } = await import("../../src/sessions.ts"),
    { parseQuery } = await import("../../src/search.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-parent-alias-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const real = join(dir, "sessions", "Z"),
      alias = join(dir, "sessions", cwdDirName("/project")),
      archived = join(dir, "sessions-archive", "Z", "parent.jsonl"),
      live = join(real, "parent.jsonl"),
      child = join(real, "child.jsonl");
    mkdirSync(real, { recursive: true });
    mkdirSync(dirname(archived), { recursive: true });
    fs.symlinkSync(real, alias);
    const header = (id: string, extra: object = {}) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
        ...extra,
      });
    fs.writeFileSync(archived, header("parent"));
    fs.writeFileSync(live, `${header("parent")}\n`);
    fs.writeFileSync(
      child,
      `${header("child", { parentSession: archived })}\n`,
    );
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const records = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
        archiveFilter: "active",
      });
      const visible = join(alias, "parent.jsonl");
      assert.equal(records.find((r) => r.rawId === "child")?.relation, "fork");
      assert.equal(
        events.filter(
          (e) =>
            (e.kind === "scan" || e.kind === "readdir") &&
            e.path.includes("sessions-archive"),
        ).length,
        0,
      );
      const before = events.length;
      const rows = buildRows(records, {
        query: parseQuery(""),
        sort: "threaded",
        expand: new Set([visible]),
      });
      assert.equal(rows.find((row) => row.record.rawId === "child")?.depth, 1);
      assert.equal(events.length, before);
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

test("sibling directory aliases render child beneath the visible physical parent without render reads", async () => {
  const fs = (await import("node:fs")).default,
    { buildRows } = await import("../../src/sessions.ts"),
    { parseQuery } = await import("../../src/search.ts");
  const dir = mkdtempSync(join(tmpdir(), "parent-sibling-aliases-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions"),
      real = join(live, "M"),
      a = join(live, "A"),
      z = join(live, "Z");
    mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, a);
    fs.symlinkSync(real, z);
    const header = (id: string, extra: object = {}) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
        ...extra,
      }) + "\n";
    fs.writeFileSync(join(real, "p.jsonl"), header("parent"));
    fs.writeFileSync(
      join(real, "c.jsonl"),
      header("child", { parentSession: join(z, "p.jsonl") }),
    );
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const records = await new SessionCatalog().load("all", "/project", {
        sources: ["live"],
        archiveFilter: "active",
      });
      const parent = records.find((r) => r.rawId === "parent")!,
        child = records.find((r) => r.rawId === "child")!;
      assert.equal(parent.info.path, join(a, "p.jsonl"));
      assert.equal(child.relation, "fork");
      const before = events.length;
      const rows = buildRows(records, {
        query: parseQuery(""),
        sort: "threaded",
        expand: new Set([parent.info.path]),
      });
      assert.equal(rows.find((r) => r.record.rawId === "child")?.depth, 1);
      assert.equal(events.length, before);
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

test("hard-linked sidecar and legacy index never read live JSONL inode", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { readSidecar, rebuildSidecarSync } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { setHostCapabilities } = await import(
      "../../src/fork/host-capabilities.ts"
    ),
    dir = mkdtempSync(join(tmpdir(), "metadata-hardlink-inode-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "victim.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl"),
      meta = join(dir, "sessions-archive", "A", "x.meta.json"),
      index = join(dir, "sessions-archive", "index.json");
    mkdirSync(dirname(live), { recursive: true });
    mkdirSync(dirname(archive), { recursive: true });
    const header =
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n";
    fs.writeFileSync(live, header + "secret\n");
    fs.writeFileSync(archive, header);
    fs.linkSync(live, meta);
    const target = fs.statSync(live),
      open = fs.openSync,
      read = fs.readFileSync,
      readSync = fs.readSync,
      opened = new Set<number>(),
      reads: string[] = [];
    fs.openSync = ((p: any, ...args: any[]) => {
      const fd = (open as any)(p, ...args);
      const st = fs.fstatSync(fd);
      if (st.dev === target.dev && st.ino === target.ino) opened.add(fd);
      return fd;
    }) as typeof fs.openSync;
    fs.readFileSync = ((p: any, ...args: any[]) => {
      if (opened.has(p)) reads.push("readFile");
      return (read as any)(p, ...args);
    }) as typeof fs.readFileSync;
    fs.readSync = ((fd: any, ...args: any[]) => {
      if (opened.has(fd)) reads.push("read");
      return (readSync as any)(fd, ...args);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      const restore = setHostCapabilities({
        directory: true,
        metadata: true,
        jsonl: false,
      });
      try {
        assert.equal(readSidecar(archive), undefined);
      } finally {
        restore();
      }
      fs.unlinkSync(meta);
      fs.linkSync(live, index);
      assert.equal(rebuildSidecarSync(archive).status, "written");
      assert.deepEqual(reads, []);
      assert.equal(opened.size, 0);
    } finally {
      fs.openSync = open;
      fs.readFileSync = read;
      fs.readSync = readSync;
      syncBuiltinESMExports();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canonical existing archive parent uses sidecar with JSONL capability disabled", async () => {
  const fs = (await import("node:fs")).default,
    { setHostCapabilities } = await import(
      "../../src/fork/host-capabilities.ts"
    ),
    { rebuildSidecarSync } = await import("../../src/fork/archive-sidecar.ts"),
    { buildRows } = await import("../../src/sessions.ts"),
    { parseQuery } = await import("../../src/search.ts");
  const dir = mkdtempSync(join(tmpdir(), "canonical-archive-parent-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const physical = join(dir, "physical-archive"),
      root = join(dir, "sessions-archive"),
      slug = cwdDirName("/project"),
      parent = join(root, slug, "p.jsonl"),
      child = join(root, slug, "c.jsonl");
    mkdirSync(physical);
    fs.symlinkSync(physical, root);
    mkdirSync(dirname(parent), { recursive: true });
    const h = (id: string, parentSession?: string) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
        ...(parentSession ? { parentSession } : {}),
      }) +
      "\n" +
      JSON.stringify({
        type: "message",
        id: "shared",
        message: { role: "user", content: id },
      }) +
      "\n";
    fs.writeFileSync(parent, h("parent"));
    fs.writeFileSync(child, h("child", fs.realpathSync(parent)));
    assert.equal(rebuildSidecarSync(parent).status, "written");
    assert.equal(rebuildSidecarSync(child).status, "written");
    clearLiteCache();
    const events: ProbeEvent[] = [],
      stop = setReadProbe((e) => events.push(e)),
      restore = setHostCapabilities({
        directory: true,
        metadata: true,
        jsonl: false,
      });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
          sources: ["archive"],
        }),
        p = rows.find((r) => r.rawId === "parent")!,
        c = rows.find((r) => r.rawId === "child")!;
      assert.ok(p && c);
      assert.equal(c.relation, "fork");
      assert.equal(
        buildRows(rows, {
          query: parseQuery(""),
          sort: "threaded",
          expand: new Set([p.info.path]),
        }).find((r) => r.record.rawId === "child")?.depth,
        1,
      );
      assert.equal(
        events.filter(
          (e) =>
            (e.path === parent || e.path === child) &&
            (e.kind === "scan" ||
              e.kind === "readStart" ||
              e.kind === "firstEntry"),
        ).length,
        0,
      );
    } finally {
      restore();
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("contradictory parent presence sidecar rebuilds only child and restores nesting", async () => {
  const { readFileSync, writeFileSync } = await import("node:fs"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts"),
    { buildRows } = await import("../../src/sessions.ts");
  const dir = mkdtempSync(join(tmpdir(), "sidecar-parent-invalid-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project")),
      parent = join(base, "p.jsonl"),
      child = join(base, "c.jsonl"),
      neighbor = join(base, "n.jsonl");
    mkdirSync(base, { recursive: true });
    for (const [file, id, par] of [
      [parent, "parent", undefined],
      [child, "child", parent],
      [neighbor, "neighbor", undefined],
    ] as const)
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(par ? { parentSession: par } : {}) })}\n${JSON.stringify({ type: "message", id: "shared", message: { role: "user", content: id } })}\n`,
      );
    await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    const corrupted = JSON.parse(readFileSync(sidecarPath(child), "utf8"));
    assert.equal(corrupted.parentSessionPath, parent);
    assert.equal(corrupted.parentPresent, true);
    corrupted.parentPresent = false;
    writeFileSync(sidecarPath(child), JSON.stringify(corrupted));
    clearLiteCache();
    const events: ProbeEvent[] = [],
      stop = setReadProbe((e) => events.push(e));
    let rows;
    try {
      rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
    } finally {
      stop();
    }
    assert.deepEqual(
      events.filter((e) => e.kind === "scan").map((e) => e.path),
      [child],
    );
    assert.equal(rows.find((r) => r.rawId === "child")?.relation, "fork");
    const { parseQuery } = await import("../../src/search.ts");
    const row = buildRows(rows, {
      query: parseQuery(""),
      sort: "threaded",
      expand: new Set([parent]),
    }).find((r) => r.record.rawId === "child");
    assert.equal(row?.depth, 1);
    assert.equal(
      JSON.parse(readFileSync(sidecarPath(child), "utf8")).parentPresent,
      true,
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
