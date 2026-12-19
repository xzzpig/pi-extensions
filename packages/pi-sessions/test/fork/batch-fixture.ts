import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import { cwdDirName, sessionsRoot } from "../../src/paths.ts";
export function fixture(t: TestContext) {
  const env = process.env;
  const dir = mkdtempSync(join(tmpdir(), "batch-"));
  process.env = { ...env, PI_CODING_AGENT_DIR: dir };
  delete process.env.PI_SESSIONS_ARCHIVE_DIR;
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  const req = {
    cwd: "/example",
    current: (): string | undefined => undefined,
    all: false,
    cutoff: Date.parse("2025-01-01Z"),
  };
  function add(
    id: string,
    parentSession?: string,
    timestamp = "2020-01-01T00:00:00Z",
    cwd = req.cwd,
  ) {
    const folder = join(sessionsRoot(), cwdDirName(cwd));
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `2020-01-01T00-00-00-000Z_${id}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd,
        timestamp,
        parentSession,
      }) + "\n",
    );
    return path;
  }
  return { add, req, dir };
}
