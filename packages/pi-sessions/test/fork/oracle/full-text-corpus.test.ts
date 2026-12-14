import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { cwdDirName } from "../../../src/paths.ts";
import { clearLiteCache } from "../../../src/fork/lite-session-info.ts";
const baseline = await import(
  pathToFileURL(
    resolve(
      import.meta.dirname,
      "../../../.baseline/packages/pi-sessions/src/sessions.ts",
    ),
  ).href
);
function inEnv(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "full-oracle-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return fn(dir).finally(() => {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("Full mixed message corpus equals the pinned baseline public loader", async () =>
  inEnv(async (dir) => {
    const { FullTextStore } = await import("../../../src/fork/full-text.ts"),
      { SessionCatalog } = await import("../../../src/fork/session-catalog.ts"),
      file = join(dir, "sessions", cwdDirName("/project"), "corpus.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const entries = [
      {
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      },
      {
        type: "message",
        id: "1",
        message: {
          role: "user",
          content: [
            { type: "text", text: "alpha" },
            { type: "image", data: "ignored" },
            { type: "text", text: "beta" },
          ],
        },
      },
      {
        type: "message",
        id: "2",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "excluded" },
            { type: "text", text: "gamma" },
          ],
        },
      },
      {
        type: "message",
        id: "3",
        message: { role: "toolResult", content: "excluded" },
      },
      { type: "message", id: "4", message: { role: "user", content: "" } },
      { type: "message", id: "5", message: { role: "user", content: "omega" } },
    ];
    writeFileSync(
      file,
      `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    const oracle = (await baseline.loadSessions("current", "/project")).find(
        (r: any) => r.info.path === file,
      ),
      record = (
        await new SessionCatalog().load("current", "/project", {
          sources: ["live"],
        })
      )[0]!,
      store = new FullTextStore();
    assert.ok(oracle);
    assert.equal(await store.scan(record), oracle.info.allMessagesText);
    assert.equal(oracle.info.allMessagesText, "alpha beta gamma omega");
  }));
