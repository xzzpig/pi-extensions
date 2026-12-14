import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { invalidateCatalog } from "../../src/fork/catalog-invalidation.ts";
import { beginMutation } from "../../src/fork/mutation-log.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { cwdDirName } from "../../src/paths.ts";
function seed(file: string, id: string, parent?: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(parent ? { parentSession: parent } : {}) })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: id } })}\n`,
  );
}
function env(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "invalidate-catalog-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return fn(dir).finally(() => {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
}
function inject(catalog: SessionCatalog, paths: string[]): void {
  const mutation = beginMutation();
  for (const path of paths) mutation.recordTouched(path);
  invalidateCatalog(catalog, mutation.endMutation());
}

test("injected operation results invalidate only touched tree and slug directories", async () => {
  for (const operation of ["archive", "restore", "rename", "delete"] as const)
    await env(async (dir) => {
      const live = join(dir, "sessions"),
        archive = join(dir, "sessions-archive"),
        files = [
          join(live, "A", "a.jsonl"),
          join(live, "B", "b.jsonl"),
          join(archive, "A", "c.jsonl"),
          join(archive, "B", "d.jsonl"),
        ];
      for (const [i, file] of files.entries()) seed(file, `id-${i}`);
      const catalog = new SessionCatalog();
      await catalog.load("all", "/project");
      const touched =
        operation === "archive" || operation === "restore"
          ? [files[0]!, files[2]!]
          : operation === "rename"
            ? [files[2]!]
            : [files[0]!];
      inject(catalog, touched);
      const events: ProbeEvent[] = [];
      const stop = setReadProbe((e) => events.push(e));
      try {
        await catalog.load("all", "/project");
        const enumerated = events
          .filter((e) => e.kind === "readdir")
          .map((e) => e.path)
          .sort();
        assert.deepEqual(
          enumerated,
          [...new Set(touched.map(dirname))].sort(),
          operation,
        );
        const scans = events
          .filter((e) => e.kind === "scan")
          .map((e) => e.path);
        assert.ok(
          scans.every((p) => touched.includes(p)),
          operation,
        );
      } finally {
        stop();
      }
    });
});

test("deleting a cross-cwd parent repairs relation without enumerating child slug", async () =>
  env(async (dir) => {
    const root = join(dir, "sessions"),
      parent = join(root, "A", "p.jsonl"),
      child = join(root, "B", "c.jsonl");
    seed(parent, "parent");
    seed(child, "child", parent);
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("all", "/project")).find((r) => r.rawId === "child")
        ?.relation,
      "fork",
    );
    unlinkSync(parent);
    inject(catalog, [parent]);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await catalog.load("all", "/project");
      assert.equal(rows.find((r) => r.rawId === "child")?.relation, "subagent");
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === dirname(child))
          .length,
        0,
      );
      assert.equal(
        events.filter((e) => e.kind === "scan" && e.path === child).length,
        0,
      );
    } finally {
      stop();
    }
  }));

test("all-current-all keeps warm root membership and empty slug membership", async () =>
  env(async (dir) => {
    const root = join(dir, "sessions"),
      archive = join(dir, "sessions-archive"),
      current = join(root, cwdDirName("/project"), "x.jsonl"),
      other = join(root, "other", "y.jsonl");
    seed(current, "current");
    seed(other, "other");
    mkdirSync(archive, { recursive: true });
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      await catalog.load("current", "/project");
      await catalog.load("all", "/project");
      assert.equal(events.filter((e) => e.kind === "readdir").length, 0);
      unlinkSync(current);
      inject(catalog, [current]);
      events.length = 0;
      await catalog.load("all", "/project");
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === root).length,
        0,
      );
      assert.equal(
        events.filter(
          (e) => e.kind === "readdir" && e.path === dirname(current),
        ).length,
        1,
      );
    } finally {
      stop();
    }
  }));

test("a newly created archive slug refreshes only archive root and affected slugs", async () =>
  env(async (dir) => {
    const live = join(dir, "sessions"),
      archive = join(dir, "sessions-archive"),
      source = join(live, "A", "x.jsonl"),
      unrelated = join(live, "B", "y.jsonl"),
      existing = join(archive, "B", "z.jsonl"),
      target = join(archive, "A", "x.jsonl");
    seed(source, "x");
    seed(unrelated, "y");
    seed(existing, "z");
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    unlinkSync(source);
    seed(target, "x");
    inject(catalog, [source, dirname(target), target]);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      await catalog.load("all", "/project");
      const dirs = events
        .filter((e) => e.kind === "readdir")
        .map((e) => e.path)
        .sort();
      assert.deepEqual(
        dirs,
        [archive, dirname(source), dirname(target)].sort(),
      );
      assert.equal(
        events.filter(
          (e) =>
            e.kind === "scan" && (e.path === unrelated || e.path === existing),
        ).length,
        0,
      );
    } finally {
      stop();
    }
  }));

test("file-only partial mutation preserves both cached root memberships", async () =>
  env(async (dir) => {
    const live = join(dir, "sessions", "A", "a.jsonl"),
      archive = join(dir, "sessions-archive", "B", "b.jsonl");
    seed(live, "a");
    seed(archive, "b");
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    const mutation = beginMutation();
    mutation.recordTouched(live);
    mutation.markPartial();
    invalidateCatalog(catalog, mutation.endMutation());
    const dirs: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "readdir") dirs.push(e.path);
    });
    try {
      await catalog.load("all", "/project");
      assert.ok(!dirs.includes(join(dir, "sessions")));
      assert.ok(!dirs.includes(join(dir, "sessions-archive")));
      assert.ok(dirs.includes(dirname(live)));
    } finally {
      stop();
    }
  }));

test("direct SDK rename and resume uncertainty retain unrelated module scan caches", async () => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
    { renameSessionFile } = await import("../../src/rename.ts"),
    { resume } = await import("../../src/fork/resume.ts");
  for (const mode of ["rename", "resume-cancel", "resume-throw"] as const)
    await env(async (dir) => {
      const a = join(dir, "sessions", "A", "a.jsonl"),
        b = join(dir, "sessions", "B", "b.jsonl");
      seed(a, "a");
      seed(b, "b");
      const rows = await new SessionCatalog().load("all", "/project", {
          sources: ["live"],
        }),
        record = rows.find((r) => r.info.path === a)!;
      assert.ok(record);
      let result:
        | import("../../src/fork/mutation-log.ts").MutationResult
        | undefined;
      if (mode === "rename") {
        const original = SessionManager.open;
        SessionManager.open = (() => {
          throw Error("SDK failed");
        }) as typeof SessionManager.open;
        try {
          assert.throws(() => renameSessionFile(a, "New"), /SDK failed/);
        } finally {
          SessionManager.open = original;
        }
      } else {
        const ctx = {
          sessionManager: { getSessionFile: () => undefined },
          ui: { notify() {} },
          switchSession: async () => {
            if (mode === "resume-throw") throw Error("SDK failed");
            return { cancelled: true };
          },
        };
        await resume(ctx as never, record, (r) => (result = r));
        assert.equal(result?.mutationUncertain, true);
      }
      const events: ProbeEvent[] = [],
        stop = setReadProbe((e) => events.push(e));
      try {
        await new SessionCatalog().load("all", "/project", {
          sources: ["live"],
        });
      } finally {
        stop();
      }
      assert.ok(
        events.some((e) => e.kind === "scan" && e.path === a),
        mode,
      );
      assert.equal(
        events.filter((e) => e.kind === "scan" && e.path === b).length,
        0,
        mode,
      );
    });
});

test("performed result with empty touched invalidates every captured tree and lite entry", async () =>
  env(async (dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "B", "y.jsonl");
    seed(live, "live");
    seed(archive, "archive");
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    const { readLiteSessionInfo } = await import(
      "../../src/fork/lite-session-info.ts"
    );
    await readLiteSessionInfo(archive, {
      fresh: true,
      root: join(dir, "sessions-archive"),
    });
    const result = {
      ...beginMutation().endMutation(),
      performed: true,
      partial: false,
      touched: [],
      writeIntents: [],
    };
    invalidateCatalog(catalog, result, [live, archive]);
    const events: ProbeEvent[] = [],
      stop = setReadProbe((e) => events.push(e));
    try {
      await catalog.load("all", "/project");
      await readLiteSessionInfo(archive, {
        root: join(dir, "sessions-archive"),
      });
    } finally {
      stop();
    }
    const dirs = events.filter((e) => e.kind === "readdir").map((e) => e.path);
    assert.ok(dirs.includes(dirname(live)));
    assert.ok(dirs.includes(dirname(archive)));
    assert.ok(events.some((e) => e.kind === "scan" && e.path === live));
    assert.ok(events.some((e) => e.kind === "scan" && e.path === archive));
  }));
