import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { cwdDirName } from "../../src/paths.ts";

function seed(file: string, id: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
  );
}
function environment(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "filter-matrix-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return fn(dir).finally(() => {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("scope and archive filter matrix reads only included trees", async () =>
  environment(async (dir) => {
    const here = cwdDirName("/project"),
      other = cwdDirName("/other"),
      live = join(dir, "sessions"),
      archive = join(dir, "sessions-archive");
    seed(join(live, here, "live.jsonl"), "live");
    seed(join(live, other, "other-live.jsonl"), "other-live");
    seed(join(archive, here, "archived.jsonl"), "archived");
    seed(join(archive, other, "other-archived.jsonl"), "other-archived");
    for (const scope of ["current", "all"] as const)
      for (const filter of ["active", "archived", "all"] as const) {
        clearLiteCache();
        const sources =
          filter === "active"
            ? (["live"] as const)
            : filter === "archived"
              ? (["archive"] as const)
              : (["live", "archive"] as const);
        const events: ProbeEvent[] = [];
        const stop = setReadProbe((e) => events.push(e));
        try {
          const rows = await new SessionCatalog().load(scope, "/project", {
            sources,
            archiveFilter: filter,
          });
          const expected = [
            ...(filter !== "archived"
              ? ["live", ...(scope === "all" ? ["other-live"] : [])]
              : []),
            ...(filter !== "active"
              ? ["archived", ...(scope === "all" ? ["other-archived"] : [])]
              : []),
          ].sort();
          assert.deepEqual(
            rows.map((r) => r.rawId).sort(),
            expected,
            `${scope}/${filter}`,
          );
          const excluded =
            filter === "active"
              ? archive
              : filter === "archived"
                ? live
                : undefined;
          if (excluded)
            assert.equal(
              events.filter(
                (e) => e.path.startsWith(`${excluded}/`) || e.path === excluded,
              ).length,
              0,
              `${scope}/${filter}`,
            );
        } finally {
          stop();
        }
      }
  }));

test("archived filter keeps different-ID and headerless live twins; zero IDs remain distinct", async () =>
  environment(async (dir) => {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug),
      archive = join(dir, "sessions-archive", slug);
    seed(join(live, "different.jsonl"), "live");
    seed(join(archive, "different.jsonl"), "archived");
    seed(join(archive, "tail.jsonl"), "archive-tail");
    writeFileSync(
      join(live, "tail.jsonl"),
      '{"type":"message","id":"m","message":{"role":"user","content":"tail"}}\n',
    );
    seed(join(live, "zero.jsonl"), 0);
    seed(join(archive, "zero.jsonl"), 0);
    for (let pass = 0; pass < 2; pass++) {
      clearLiteCache();
      const archived = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        archiveFilter: "archived",
      });
      assert.deepEqual(
        archived.map((r) => r.rawId).sort(),
        [0, "archive-tail", "archived"].sort(),
      );
      const both = await new SessionCatalog().load("current", "/project", {
        sources: ["live", "archive"],
        archiveFilter: "all",
      });
      assert.equal(both.filter((r) => r.rawId === 0).length, 2);
    }
  }));
