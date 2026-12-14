import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { setGuardProbe } from "../../src/fork/guard-probe.ts";
import { sidecarPath } from "../../src/fork/archive-sidecar.ts";
import { cwdDirName } from "../../src/paths.ts";

function seed(file: string, id: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
  );
}
function withEnv(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pending-sidecars-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return fn(dir).finally(() => {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("failed installation retries only its pending file after switching away and back", async () =>
  withEnv(async (dir) => {
    const slug = cwdDirName("/project"),
      file = join(dir, "sessions-archive", slug, "a.jsonl"),
      neighbor = join(dir, "sessions-archive", slug, "b.jsonl"),
      live = join(dir, "sessions", slug, "live.jsonl");
    seed(file, "a");
    seed(neighbor, "b");
    seed(live, "live");
    const catalog = new SessionCatalog(),
      events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    const stopFail = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && e.path === file)
        throw Error("disk denied");
    });
    try {
      let rows = await catalog.load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 2);
      assert.equal(catalog.isPending(file), true);
      assert.equal(catalog.isPending(neighbor), false);
      assert.equal(existsSync(sidecarPath(file)), false);
      stopFail();
      await catalog.load("current", "/project", { sources: ["live"] });
      events.length = 0;
      rows = await catalog.load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 2);
      assert.equal(catalog.isPending(file), false);
      assert.equal(existsSync(sidecarPath(file)), true);
      assert.deepEqual(
        events.filter((e) => e.kind === "scan").map((e) => e.path),
        [file],
      );
      assert.equal(events.filter((e) => e.kind === "readdir").length, 0);
      unlinkSync(sidecarPath(neighbor));
      events.length = 0;
      rows = await catalog.load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 2);
      assert.equal(existsSync(sidecarPath(neighbor)), false);
      assert.equal(
        events.filter((e) => e.kind === "scan" || e.kind === "readdir").length,
        0,
      );
      assert.equal(
        (
          await new SessionCatalog().load("current", "/project", {
            sources: ["archive"],
          })
        ).length,
        2,
      );
      assert.equal(existsSync(sidecarPath(neighbor)), true);
    } finally {
      stopFail();
      stopRead();
    }
  }));

test("two unstable initial scans enter pending; warm retry has two-scan budget", async () =>
  withEnv(async (dir) => {
    const slug = cwdDirName("/project"),
      file = join(dir, "sessions-archive", slug, "a.jsonl"),
      neighbor = join(dir, "sessions-archive", slug, "b.jsonl"),
      live = join(dir, "sessions", slug, "live.jsonl");
    seed(file, "a");
    seed(neighbor, "b");
    seed(live, "live");
    const catalog = new SessionCatalog(),
      events: ProbeEvent[] = [];
    let scan = 0,
      changed = 0;
    const stop = setReadProbe((e) => {
      events.push(e);
      if (e.path === file && e.kind === "scan") scan++;
    });
    try {
      let rows = await catalog.load("current", "/project", {
        sources: ["archive"],
        readBlock: async (read) => {
          const n = await read();
          if (n > 0 && scan > changed) {
            changed = scan;
            appendFileSync(
              file,
              `${JSON.stringify({ type: "session_info", name: `change-${scan}` })}\n`,
            );
          }
          return n;
        },
      });
      assert.equal(rows.length, 2);
      assert.equal(scan, 2);
      assert.equal(catalog.isPending(file), true);
      assert.equal(existsSync(sidecarPath(file)), false);
      await catalog.load("current", "/project", { sources: ["live"] });
      events.length = 0;
      let mutated = false;
      rows = await catalog.load("current", "/project", {
        sources: ["archive"],
        readBlock: async (read) => {
          const n = await read();
          if (n > 0 && !mutated) {
            mutated = true;
            appendFileSync(file, '{"type":"session_info","name":"final"}\n');
          }
          return n;
        },
      });
      assert.equal(rows.find((r) => r.rawId === "a")?.info.name, "final");
      assert.equal(
        events.filter((e) => e.kind === "scan" && e.path === file).length,
        2,
      );
      assert.equal(
        events.filter((e) => e.kind === "scan" && e.path === neighbor).length,
        0,
      );
      assert.equal(events.filter((e) => e.kind === "readdir").length, 0);
      assert.equal(catalog.isPending(file), false);
      assert.equal(existsSync(sidecarPath(file)), true);
    } finally {
      stop();
    }
  }));

test("pending malformed tail remains pending until repaired", async () =>
  withEnv(async (dir) => {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "a.jsonl",
    );
    seed(file, "a");
    appendFileSync(file, '{"type":');
    const catalog = new SessionCatalog();
    for (let i = 0; i < 2; i++) {
      assert.equal(
        (await catalog.load("current", "/project", { sources: ["archive"] }))
          .length,
        1,
      );
      assert.equal(catalog.isPending(file), true);
      assert.equal(existsSync(sidecarPath(file)), false);
    }
    seed(file, "a");
    assert.equal(
      (await catalog.load("current", "/project", { sources: ["archive"] }))
        .length,
      1,
    );
    assert.equal(catalog.isPending(file), false);
    assert.equal(existsSync(sidecarPath(file)), true);
  }));

test("reopened live alias revalidates equal-fingerprint physical identity", async () =>
  withEnv(async (dir) => {
    const { utimesSync } = await import("node:fs");
    const root = join(dir, "sessions"),
      alias = join(root, cwdDirName("/project")),
      a = join(root, "A", "x.jsonl"),
      b = join(root, "B", "x.jsonl");
    seed(a, "a");
    seed(b, "b");
    const fixed = new Date("2024-01-01");
    utimesSync(a, fixed, fixed);
    utimesSync(b, fixed, fixed);
    symlinkSync(dirname(a), alias);
    const first = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
    });
    assert.equal(first[0]?.rawId, "a");
    unlinkSync(alias);
    symlinkSync(dirname(b), alias);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const next = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      });
      assert.equal(next[0]?.rawId, "b");
      assert.equal(next[0]?.physicalIdentity?.realPath, b);
      assert.equal(events.filter((e) => e.kind === "scan").length, 1);
    } finally {
      stop();
    }
  }));

test("pending retry drops an alias retargeted during the scan without writing a sidecar", async () =>
  withEnv(async (dir) => {
    const { utimesSync } = await import("node:fs");
    const root = join(dir, "sessions-archive"),
      alias = join(root, cwdDirName("/project"), "alias.jsonl"),
      b = join(root, "B", "x.jsonl"),
      c = join(root, "C", "x.jsonl");
    seed(b, "b");
    seed(c, "c");
    const fixed = new Date("2024-01-01");
    utimesSync(b, fixed, fixed);
    utimesSync(c, fixed, fixed);
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(b, alias);
    const catalog = new SessionCatalog();
    const fail = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && e.path === alias)
        throw Error("disk denied");
    });
    try {
      assert.equal(
        (await catalog.load("current", "/project", { sources: ["archive"] }))
          .length,
        1,
      );
      assert.equal(catalog.isPending(alias), true);
    } finally {
      fail();
    }
    let swapped = false;
    const rows = await catalog.load("current", "/project", {
      sources: ["archive"],
      readBlock: async (read) => {
        const n = await read();
        if (n > 0 && !swapped) {
          swapped = true;
          unlinkSync(alias);
          symlinkSync(c, alias);
        }
        return n;
      },
    });
    assert.equal(swapped, true);
    assert.deepEqual(rows, []);
    assert.equal(catalog.isPending(alias), false);
    assert.equal(existsSync(sidecarPath(b)), false);
    assert.equal(existsSync(sidecarPath(c)), false);
  }));

test("cancelled refreshed pending batch commits the repaired snapshot before switching scope", async () =>
  withEnv(async (dir) => {
    const slug = cwdDirName("/project"),
      file = join(dir, "sessions-archive", slug, "a.jsonl"),
      neighbor = join(dir, "sessions-archive", slug, "b.jsonl"),
      live = join(dir, "sessions", slug, "live.jsonl");
    seed(file, "a");
    seed(neighbor, "b");
    seed(live, "live");
    const catalog = new SessionCatalog(),
      events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    let fail = true;
    const stopFail = setGuardProbe((e) => {
      if (fail && e.kind === "sidecar-before-install" && e.path === file)
        throw Error("injected");
    });
    try {
      await catalog.load("current", "/project", { sources: ["archive"] });
      assert.equal(catalog.isPending(file), true);
      appendFileSync(
        file,
        `${JSON.stringify({ type: "session_info", name: "new name" })}\n`,
      );
      fail = false;
      const controller = new AbortController();
      let frame = false;
      await assert.rejects(
        catalog.load("current", "/project", {
          sources: ["archive"],
          signal: controller.signal,
          onProgress(rows) {
            assert.equal(
              rows.find((r) => r.info.path === file)?.info.name,
              "new name",
            );
            frame = true;
            controller.abort();
          },
        }),
        { name: "AbortError" },
      );
      assert.equal(frame, true);
      assert.equal(existsSync(sidecarPath(file)), true);
      await catalog.load("current", "/project", { sources: ["live"] });
      events.length = 0;
      const rows = await catalog.load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(
        rows.find((r) => r.info.path === file)?.info.name,
        "new name",
      );
      assert.equal(
        events.filter((e) => e.kind === "scan" || e.kind === "readdir").length,
        0,
      );
    } finally {
      stopRead();
      stopFail();
    }
  }));
