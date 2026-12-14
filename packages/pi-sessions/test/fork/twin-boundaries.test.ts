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
import { test } from "node:test";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { cwdDirName } from "../../src/paths.ts";
import { readSidecar, rebuildSidecar } from "../../src/fork/archive-sidecar.ts";

function seed(file: string, id: unknown, padding = 0): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(padding ? { padding: "x".repeat(padding) } : {}) })}\n`,
  );
}

test("archived twin hiding uses truthy strict raw IDs on cold and sidecar paths", async () => {
  for (const [label, liveId, archiveId, hidden] of [
    ["same", "id", "id", true],
    ["both-missing", undefined, undefined, false],
    ["empty", "", "", false],
    ["one-missing", "id", undefined, false],
    ["number", 7, 7, true],
    ["mixed", 7, "7", false],
    ["zero", 0, 0, false],
    ["false", false, false, false],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), `twin-${label}-`)),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const slug = cwdDirName("/project"),
        live = join(dir, "sessions", slug, "x.jsonl"),
        archive = join(dir, "sessions-archive", slug, "x.jsonl");
      seed(live, liveId);
      seed(archive, archiveId);
      for (let pass = 0; pass < 2; pass++) {
        clearLiteCache();
        const events: ProbeEvent[] = [];
        const stop = setReadProbe((e) => events.push(e));
        try {
          const rows = await new SessionCatalog().load("current", "/project", {
            sources: ["archive"],
            archiveFilter: "archived",
          });
          assert.equal(rows.length, hidden ? 0 : 1, `${label} pass ${pass}`);
          if (!hidden) assert.equal(Object.is(rows[0]!.rawId, archiveId), true);
          if (pass === 1)
            assert.equal(
              events.filter(
                (e) =>
                  e.path === archive &&
                  ["scan", "readStart", "firstEntry", "header"].includes(
                    e.kind,
                  ),
              ).length,
              0,
            );
          assert.ok(readSidecar(archive));
          const both = await new SessionCatalog().load("current", "/project", {
            sources: ["live", "archive"],
            archiveFilter: "all",
          });
          assert.equal(
            both.length,
            hidden ? 1 : 2,
            `${label} all pass ${pass}`,
          );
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
  }
});

test("oversized live twin probe retains the archive and reads at most 4 KiB", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    open = fs.openSync,
    read = fs.readSync;
  const dir = mkdtempSync(join(tmpdir(), "twin-big-header-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let fd = -1,
    bytes = 0;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(live, "id", 8000);
    seed(archive, "id");
    fs.openSync = ((path: import("node:fs").PathLike, ...args: unknown[]) => {
      const result = (open as Function)(path, ...args) as number;
      if (String(path) === live) fd = result;
      return result;
    }) as typeof fs.openSync;
    fs.readSync = ((descriptor: number, ...args: unknown[]) => {
      const n = (read as Function)(descriptor, ...args) as number;
      if (descriptor === fd) bytes += n;
      return n;
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        archiveFilter: "archived",
      });
      assert.equal(rows.length, 1);
      assert.ok(bytes > 0 && bytes <= 4096, `read ${bytes} bytes`);
    } finally {
      fs.openSync = open;
      fs.readSync = read;
      syncBuiltinESMExports();
    }
  } finally {
    fs.openSync = open;
    fs.readSync = read;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-tree slug alias cannot hide or content-read the archived twin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "twin-cross-tree-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      alias = join(dir, "sessions", slug);
    seed(archive, "id");
    assert.equal((await rebuildSidecar(archive)).status, "written");
    clearLiteCache();
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(dirname(archive), alias);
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
            (e.path === join(alias, "x.jsonl") || e.path === archive) &&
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
