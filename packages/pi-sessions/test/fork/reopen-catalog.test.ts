import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { sidecarPath } from "../../src/fork/archive-sidecar.ts";
import { cwdDirName } from "../../src/paths.ts";

test("reopening reuses live facts and valid sidecars, rebuilding only missing or stale sidecars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reopen-catalog-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "live.jsonl"),
      valid = join(dir, "sessions-archive", slug, "valid.jsonl"),
      missing = join(dir, "sessions-archive", slug, "missing.jsonl"),
      stale = join(dir, "sessions-archive", slug, "stale.jsonl");
    for (const [file, id] of [
      [live, "live"],
      [valid, "valid"],
      [missing, "missing"],
      [stale, "stale"],
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: id } })}\n`,
      );
    }
    assert.equal(
      (await new SessionCatalog().load("current", "/project")).length,
      4,
    );
    let events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      assert.equal(
        (await new SessionCatalog().load("current", "/project")).length,
        4,
      );
      assert.equal(events.filter((e) => e.kind === "scan").length, 0);
      unlinkSync(sidecarPath(missing));
      const date = new Date("2030-01-01");
      utimesSync(stale, date, date);
      events = [];
      assert.equal(
        (await new SessionCatalog().load("current", "/project")).length,
        4,
      );
      assert.deepEqual(
        events
          .filter((e) => e.kind === "scan")
          .map((e) => e.path)
          .sort(),
        [missing, stale].sort(),
      );
      events = [];
      assert.equal(
        (await new SessionCatalog().load("current", "/project")).length,
        4,
      );
      assert.equal(events.filter((e) => e.kind === "scan").length, 0);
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
