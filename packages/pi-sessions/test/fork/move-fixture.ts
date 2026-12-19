import fs from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import { cwdDirName } from "../../src/paths.ts";
export function fixture(t: TestContext) {
  const base = fs.mkdtempSync(join(tmpdir(), "move-")),
    root = join(base, "sessions"),
    target = join(base, "new"),
    dir = join(root, cwdDirName(target));
  fs.mkdirSync(target);
  const old = { ...process.env };
  process.env.PI_CODING_AGENT_DIR = base;
  delete process.env.PI_SESSIONS_ARCHIVE_DIR;
  t.after(() => {
    for (const key of ["PI_CODING_AGENT_DIR", "PI_SESSIONS_ARCHIVE_DIR"])
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    fs.rmSync(base, { recursive: true, force: true });
  });
  function put(name: string, content: string) {
    const p = join(root, name);
    fs.mkdirSync(dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  }
  function add(
    name: string,
    id: string,
    parentSession?: unknown,
    prefix = "",
    cwd = "/missing",
  ) {
    return put(
      name + ".jsonl",
      prefix +
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd,
          parentSession,
          timestamp: new Date().toISOString(),
        }) +
        '\r\n{"type":"custom","id":"entry"}\n',
    );
  }
  const source = add("real/p", "p");
  const req = {
    source,
    target,
    family: false,
    current: () => ({ id: "other" }),
  };
  return { base, root, target, dir, source, req, put, add };
}
// 记录迁移动作实际使用的同步文件 API；catalog 另有异步读探针。
export function traceMoveIO(t: TestContext) {
  const calls: string[] = [];
  for (const key of [
    "readdirSync",
    "openSync",
    "readFileSync",
    "writeFileSync",
    "unlinkSync",
    "linkSync",
    "renameSync",
    "mkdirSync",
  ] as const) {
    const original = fs[key];
    t.mock.method(fs, key, (...args: unknown[]) => {
      if (typeof args[0] === "string") calls.push(`${key}:${args[0]}`);
      return Reflect.apply(original, fs, args);
    });
  }
  return calls;
}
