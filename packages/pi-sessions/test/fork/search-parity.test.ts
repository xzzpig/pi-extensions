import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { FullTextStore } from "../../src/fork/full-text.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { matchScore, parseQuery, sortRecords } from "../../src/search.ts";
import { cwdDirName } from "../../src/paths.ts";

test("Title and Full preserve parsing and ranking while phrase/anchored regex differ intentionally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-mode-parity-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    const seed = (
      file: string,
      id: string,
      name: string | undefined,
      preview: string,
      second: string,
    ) =>
      writeFileSync(
        join(base, file),
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${name ? `${JSON.stringify({ type: "session_info", id: "name", name })}\n` : ""}${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: preview } })}\n${JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: second } })}\n`,
      );
    seed("a.jsonl", "name", "needle", "preview text", "extra");
    seed("b.jsonl", "body", undefined, "needle title", "hidden middle phrase");
    const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      }),
      store = new FullTextStore();
    for (const row of rows) await store.scan(row);
    const title = store.project(rows, false),
      full = store.project(rows, true);
    for (const records of [title, full]) {
      const parsed = parseQuery('needle "title"');
      assert.equal(parsed.mode, "tokens");
      assert.deepEqual(
        parsed.tokens.map((t) => t.kind),
        ["word", "phrase"],
      );
      assert.ok(parseQuery("re:[").error);
      assert.equal(
        sortRecords(records, parseQuery("re:["), "relevance").length,
        0,
      );
      assert.deepEqual(
        sortRecords(records, parseQuery("needle"), "relevance").map(
          (r) => r.rawId,
        ),
        ["name", "body"],
      );
    }
    const byId = (records: typeof title, id: string) =>
      records.find((r) => r.rawId === id)!;
    assert.equal(
      matchScore(byId(title, "body").info, parseQuery('"middle phrase"')),
      undefined,
    );
    assert.notEqual(
      matchScore(byId(full, "body").info, parseQuery('"middle phrase"')),
      undefined,
    );
    assert.notEqual(
      matchScore(byId(title, "body").info, parseQuery("re:^needle title$")),
      undefined,
    );
    assert.equal(
      matchScore(byId(full, "body").info, parseQuery("re:^needle title$")),
      undefined,
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
