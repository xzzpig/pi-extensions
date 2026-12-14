import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { archiveSessionFile, restoreSessionFile } from "../../src/archive.ts";
import { deleteSessionFile } from "../../src/delete.ts";

function seed(path: string, id: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      type: "session",
      version: 3,
      id,
      cwd: "/project",
      timestamp: "2025-01-01",
    }) + "\n",
  );
}
function withAgent(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "operation-safety-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    fn(dir);
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("primitives refuse file aliases and cross-tree source directories", () =>
  withAgent((dir) => {
    const real = join(dir, "sessions", "A", "x.jsonl");
    seed(real, "live");
    const alias = join(dir, "sessions", "A", "alias.jsonl");
    symlinkSync(real, alias);
    assert.deepEqual(archiveSessionFile(alias), []);
    assert.equal(deleteSessionFile(alias).refused, true);
    const archived = join(dir, "sessions-archive", "B", "x.jsonl");
    seed(archived, "archive");
    symlinkSync(dirname(archived), join(dir, "sessions", "cross"));
    assert.deepEqual(
      archiveSessionFile(join(dir, "sessions", "cross", "x.jsonl")),
      [],
    );
    assert.equal(existsSync(archived), true);
    assert.equal(existsSync(real), true);
  }));

test("restore refuses missing target behind an unsafe slug alias", () =>
  withAgent((dir) => {
    const archived = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(archived, "archive");
    mkdirSync(join(dir, "sessions-archive", "B"));
    mkdirSync(join(dir, "sessions"));
    symlinkSync(join(dir, "sessions-archive", "B"), join(dir, "sessions", "A"));
    assert.deepEqual(restoreSessionFile(archived), []);
    assert.equal(existsSync(archived), true);
    assert.equal(
      existsSync(join(dir, "sessions-archive", "B", "x.jsonl")),
      false,
    );
  }));

test("different identity twins are not deleted together", () =>
  withAgent((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl");
    const archived = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "live");
    seed(archived, "other");
    const result = deleteSessionFile(live, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(result.refused, false);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(archived), true);
  }));

test("escaping artifact directory refuses archive and delete before touching files", () =>
  withAgent((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl");
    seed(live, "session");
    const external = join(dir, "outside");
    mkdirSync(external);
    writeFileSync(join(external, "run_meta.json"), "secret");
    symlinkSync(external, join(dirname(live), "subagent-artifacts"));
    assert.deepEqual(archiveSessionFile(live), []);
    assert.equal(deleteSessionFile(live).refused, true);
    assert.equal(existsSync(live), true);
    assert.equal(
      readFileSync(join(external, "run_meta.json"), "utf8"),
      "secret",
    );
  }));

test("deleting an unrelated archive twin preserves the live pending request", async () => {
  const { setPending, readPending } = await import("../../src/state.ts");
  withAgent((dir) => {
    const live = join(dir, "sessions", "A", "same.jsonl"),
      archive = join(dir, "sessions-archive", "A", "same.jsonl");
    seed(live, "L");
    seed(archive, "A");
    setPending("live-key", {
      path: live,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const result = deleteSessionFile(archive, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(result.refused, false);
    assert.equal(existsSync(live), true);
    assert.ok(readPending()["live-key"]);
  });
});

test("protected companion refuses archive and delete before moving a session", () =>
  withAgent((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl");
    seed(live, "session");
    const child = join(dirname(live), "x", "run", "transcript");
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(child, "keep");
    assert.deepEqual(archiveSessionFile(live, { protect: [child] }), []);
    assert.equal(deleteSessionFile(live, { protect: [child] }).refused, true);
    assert.equal(existsSync(live), true);
    assert.equal(readFileSync(child, "utf8"), "keep");
  }));

test("continuation retry removes an already-appended fragment without duplication", async () => {
  const { appendIfContinuationDetailed } = await import(
    "../../src/fork/continuation.ts"
  );
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const target = join(dir, "sessions-archive", "A", "x.jsonl"),
      tail = join(dir, "sessions", "A", "x.jsonl");
    seed(target, "id");
    mkdirSync(dirname(tail), { recursive: true });
    const m1 = JSON.stringify({ type: "message", id: "m1", parentId: null });
    const m2 = JSON.stringify({ type: "message", id: "m2", parentId: "m1" });
    writeFileSync(target, readFileSync(target, "utf8") + m1 + "\n" + m2 + "\n");
    writeFileSync(tail, m2 + "\n");
    const mutation = beginMutation();
    assert.equal(
      appendIfContinuationDetailed(tail, target, mutation),
      "merged",
    );
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.deepEqual(result.touched, [tail]);
    assert.equal(existsSync(tail), false);
    assert.equal(readFileSync(target, "utf8").split('"id":"m2"').length - 1, 1);
  });
});

test("conflicting replay with the same entry ID is retained without superseding", async () => {
  const { appendIfContinuationDetailed } = await import(
    "../../src/fork/continuation.ts"
  );
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const target = join(dir, "sessions-archive", "A", "x.jsonl"),
      tail = join(dir, "sessions", "A", "x.jsonl");
    seed(target, "id");
    mkdirSync(dirname(tail), { recursive: true });
    writeFileSync(
      target,
      readFileSync(target, "utf8") +
        '{"type":"message","id":"m1","parentId":null}\n{"type":"message","id":"m2","parentId":"m1","n":9007199254740992}\n',
    );
    writeFileSync(
      tail,
      '{"type":"message","id":"m2","parentId":"m1","n":9007199254740993}\n',
    );
    const before = readFileSync(target, "utf8"),
      mutation = beginMutation();
    assert.equal(
      appendIfContinuationDetailed(tail, target, mutation),
      "merged-no-bytes",
    );
    const result = mutation.endMutation();
    assert.equal(result.performed, false);
    assert.deepEqual(result.conflicts, [tail]);
    assert.equal(readFileSync(target, "utf8"), before);
    assert.equal(existsSync(tail), true);
  });
});

test("partial trash records removed session and failed remainder exactly once", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const parent = join(dir, "sessions", "A", "parent.jsonl");
    seed(parent, "parent");
    const child = join(dir, "sessions", "A", "child.jsonl");
    seed(child, "child");
    const header = JSON.parse(readFileSync(child, "utf8"));
    header.parentSession = parent;
    writeFileSync(child, JSON.stringify(header) + "\n");
    const mutation = beginMutation();
    const result = deleteSessionFile(parent, {
      mutation,
      ops: {
        trash: (paths) => {
          rmSync(paths[0]!);
          return false;
        },
        remove: () => {
          throw Error("denied");
        },
      },
    });
    const logged = mutation.endMutation();
    assert.deepEqual(result.deleted, [parent]);
    assert.deepEqual(result.failed, [child]);
    assert.equal(logged.performed, true);
    assert.equal(logged.partial, true);
    assert.deepEqual(logged.touched, [parent]);
    assert.equal(logged.successfulSessions.length, 1);
  });
});

test("children of a different-ID archived twin are not descendants of the live file", async () => {
  const { descendantFiles } = await import("../../src/archive.ts");
  withAgent((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "L");
    seed(archived, "A");
    const child = join(dir, "sessions", "A", "child.jsonl");
    seed(child, "child");
    const header = JSON.parse(readFileSync(child, "utf8"));
    header.parentSession = archived;
    writeFileSync(child, JSON.stringify(header) + "\n");
    assert.deepEqual(descendantFiles(dirname(live), live), []);
    deleteSessionFile(live, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(existsSync(archived), true);
    assert.equal(existsSync(child), true);
  });
});

test("current session via directory alias defers archiving and uses current rename", async () => {
  const { toggleArchive, renameSession } = await import(
    "../../src/commands.ts"
  );
  const { readPending } = await import("../../src/state.ts");
  const { linkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "current-alias-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl");
    seed(live, "id");
    const alias = join(dir, "sessions", "B");
    symlinkSync(dirname(live), alias);
    const selected = join(alias, "x.jsonl");
    const notices: string[] = [],
      names: string[] = [];
    const ctx = {
      cwd: "/project",
      sessionManager: { getSessionFile: () => live, getSessionId: () => "id" },
      ui: { notify: (m: string) => notices.push(m) },
    } as any;
    const pi = { setSessionName: (name: string) => names.push(name) } as any;
    const record = {
      info: {
        path: selected,
        id: "id",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      archiveDate: new Date(),
    };
    assert.equal((await toggleArchive(pi, ctx, record)).deferred, true);
    assert.ok(readPending().id);
    assert.equal(existsSync(live), true);
    assert.equal(renameSession(pi, ctx, record, "new"), true);
    assert.deepEqual(names, ["new"]);
    const hard = join(dir, "sessions", "A", "hard.jsonl");
    linkSync(live, hard);
    const hardRecord = { ...record, info: { ...record.info, path: hard } };
    assert.equal(deleteSessionFile(hard, { protect: [live] }).refused, true);
    assert.equal((await toggleArchive(pi, ctx, hardRecord)).deferred, true);
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct rename refuses a file symlink and mismatched live twins cannot resume", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts");
  const { resolveResumeTarget } = await import("../../src/commands.ts");
  withAgent((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "L");
    seed(archived, "A");
    const link = join(dirname(live), "link.jsonl");
    symlinkSync(live, link);
    const before = readFileSync(live, "utf8");
    assert.equal(renameSessionFile(link, "bad"), false);
    assert.equal(readFileSync(live, "utf8"), before);
    const record = {
      info: {
        path: archived,
        id: "A",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: true,
      archiveDate: new Date(),
    };
    assert.throws(() => resolveResumeTarget(record), /different live session/);
    assert.equal(existsSync(live), true);
    assert.equal(existsSync(archived), true);
  });
});

test("FIFO archive destination refuses without consuming the source", async () => {
  const { spawnSync } = await import("node:child_process");
  const { setReadProbe } = await import("../../src/fork/io-probe.ts");
  withAgent((dir) => {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(source, "L");
    mkdirSync(dirname(target), { recursive: true });
    assert.equal(spawnSync("mkfifo", [target]).status, 0);
    const events: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.path === target && (e.kind === "readStart" || e.kind === "header"))
        events.push(e.kind);
    });
    try {
      assert.deepEqual(archiveSessionFile(source), []);
      assert.equal(existsSync(source), true);
      assert.deepEqual(events, []);
    } finally {
      stop();
    }
  });
});

test("restore rejects a protected companion before moving any files", () =>
  withAgent((dir) => {
    const archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(archive, "id");
    const protectedFile = join(dirname(archive), "x", "run", "transcript");
    mkdirSync(dirname(protectedFile), { recursive: true });
    writeFileSync(protectedFile, "keep");
    assert.deepEqual(
      restoreSessionFile(archive, { protect: [protectedFile] }),
      [],
    );
    assert.equal(existsSync(archive), true);
    assert.equal(readFileSync(protectedFile, "utf8"), "keep");
  }));

test("delete notification counts sessions rather than transcript companions", async () => {
  const { deleteSession } = await import("../../src/commands.ts");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "id");
    const artifacts = join(dirname(file), "subagent-artifacts");
    mkdirSync(artifacts);
    writeFileSync(
      join(artifacts, "r_meta.json"),
      JSON.stringify({ parentSessionId: "x" }),
    );
    writeFileSync(join(artifacts, "r_transcript.jsonl"), "transcript");
    const notices: string[] = [];
    const ctx = {
      sessionManager: { getSessionFile: () => undefined },
      ui: { notify: (m: string) => notices.push(m) },
      cwd: "/project",
    } as any;
    const record = {
      info: {
        path: file,
        id: "id",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      archiveDate: new Date(),
    };
    deleteSession(ctx, record);
    assert.ok(notices.includes("Deleted 1 session"));
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(join(artifacts, "r_transcript.jsonl")), false);
  });
});

test("a FIFO selected as a session is refused without being moved or opened", async () => {
  const { spawnSync } = await import("node:child_process");
  const { setReadProbe } = await import("../../src/fork/io-probe.ts");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "fifo.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    assert.equal(spawnSync("mkfifo", [file]).status, 0);
    const events: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.path === file && (e.kind === "readStart" || e.kind === "header"))
        events.push(e.kind);
    });
    try {
      assert.deepEqual(archiveSessionFile(file), []);
      assert.equal(deleteSessionFile(file).refused, true);
      assert.deepEqual(events, []);
      assert.equal(existsSync(file), true);
    } finally {
      stop();
    }
  });
});

test("same-ID twins are found from the physical slug behind a directory alias", () =>
  withAgent((dir) => {
    const live = join(dir, "sessions", "real", "x.jsonl"),
      archived = join(dir, "sessions-archive", "real", "x.jsonl");
    seed(live, "same");
    seed(archived, "same");
    const aliasDir = join(dir, "sessions", "alias");
    symlinkSync(dirname(live), aliasDir);
    const alias = join(aliasDir, "x.jsonl");
    const result = deleteSessionFile(alias, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(result.refused, false);
    assert.equal(result.deleted.length, 2);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(archived), false);
  }));

test("an archive destination reached through an in-tree slug link is refused", () =>
  withAgent((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl");
    seed(live, "id");
    const archiveRoot = join(dir, "sessions-archive");
    mkdirSync(join(archiveRoot, "B"), { recursive: true });
    symlinkSync(join(archiveRoot, "B"), join(archiveRoot, "A"));
    assert.deepEqual(archiveSessionFile(live), []);
    assert.equal(existsSync(live), true);
    assert.equal(existsSync(join(archiveRoot, "B", "x.jsonl")), false);
  }));

test("zero-byte continuation append failure is partial without superseding", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(target, "id");
    mkdirSync(dirname(source), { recursive: true });
    const m1 = JSON.stringify({ type: "message", id: "m1", parentId: null }),
      m2 = JSON.stringify({ type: "message", id: "m2", parentId: "m1" });
    writeFileSync(target, readFileSync(target, "utf8") + m1 + "\n");
    writeFileSync(source, m2 + "\n");
    const before = readFileSync(target, "utf8"),
      mutation = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(source, {
          mutation,
          continuationOps: {
            append: () => {
              throw Error("injected");
            },
            unlink: () => {
              throw Error("unexpected");
            },
          },
        }),
      /Continuation could not be completed/,
    );
    const result = mutation.endMutation();
    assert.equal(result.performed, false);
    assert.equal(result.partial, true);
    assert.deepEqual(result.touched, []);
    assert.equal(readFileSync(target, "utf8"), before);
    assert.equal(existsSync(source), true);
  });
});

test("partial continuation append is recorded and retry deduplicates written entries", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts"),
    { appendSafeSessionFile } = await import("../../src/fork/safe-read.ts");
  withAgent((dir) => {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(target, "id");
    mkdirSync(dirname(source), { recursive: true });
    const m1 = JSON.stringify({ type: "message", id: "m1", parentId: null }),
      m2 = JSON.stringify({ type: "message", id: "m2", parentId: "m1" });
    writeFileSync(target, readFileSync(target, "utf8") + m1 + "\n");
    writeFileSync(source, m2 + "\n");
    const mutation = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(source, {
          mutation,
          continuationOps: {
            append: (p, text, id) => {
              appendSafeSessionFile(p, text, id);
              throw Error("after write");
            },
            unlink: () => {
              throw Error("unexpected");
            },
          },
        }),
      /Continuation could not be completed/,
    );
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.ok(result.touched.includes(target));
    assert.equal(existsSync(source), true);
    assert.deepEqual(archiveSessionFile(source), [target]);
    assert.equal(existsSync(source), false);
    assert.equal(readFileSync(target, "utf8").split('"id":"m2"').length - 1, 1);
  });
});

test("guard refusals and a newly created target slug are recorded by real primitives", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const source = join(dir, "sessions", "A", "x.jsonl");
    seed(source, "id");
    const forbidden = beginMutation();
    assert.deepEqual(
      archiveSessionFile(source, { protect: [source], mutation: forbidden }),
      [],
    );
    const refusal = forbidden.endMutation();
    assert.equal(refusal.performed, false);
    assert.equal(refusal.refusal, "protected");
    const moving = beginMutation();
    const target = join(dir, "sessions-archive", "A", "x.jsonl");
    assert.deepEqual(archiveSessionFile(source, { mutation: moving }), [
      target,
    ]);
    const result = moving.endMutation();
    assert.ok(result.touched.includes(dirname(target)));
    assert.ok(result.touched.includes(source));
    assert.ok(result.touched.includes(target));
    const restoring = beginMutation();
    assert.deepEqual(restoreSessionFile(target, { mutation: restoring }), [
      source,
    ]);
    const restored = restoring.endMutation();
    assert.ok(restored.touched.includes(target));
    assert.ok(restored.touched.includes(source));
  });
});

test("trash receives the selected physical path rather than a mutable directory alias", async () => {
  const { unlinkSync } = await import("node:fs");
  withAgent((dir) => {
    const a = join(dir, "sessions", "A", "x.jsonl"),
      b = join(dir, "sessions", "B", "x.jsonl");
    seed(a, "A");
    seed(b, "B");
    const alias = join(dir, "sessions", "alias");
    symlinkSync(dirname(a), alias);
    const result = deleteSessionFile(join(alias, "x.jsonl"), {
      ops: {
        trash: (paths) => {
          unlinkSync(alias);
          symlinkSync(dirname(b), alias);
          for (const p of paths) rmSync(p, { recursive: true, force: true });
          return true;
        },
      },
    });
    assert.equal(result.refused, false);
    assert.equal(existsSync(a), false);
    assert.equal(existsSync(b), true);
  });
});

test("restore records creating its live slug before the move", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const archive = join(dir, "sessions-archive", "A", "x.jsonl"),
      live = join(dir, "sessions", "A", "x.jsonl");
    seed(archive, "id");
    const mutation = beginMutation();
    assert.deepEqual(restoreSessionFile(archive, { mutation }), [live]);
    const result = mutation.endMutation();
    assert.ok(result.touched.includes(dirname(live)));
    assert.ok(result.touched.includes(live));
    assert.ok(result.touched.includes(archive));
  });
});

test("FIFO sibling and FIFO metadata are never opened during destructive preflight", async () => {
  const { spawnSync } = await import("node:child_process"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  withAgent((dir) => {
    const session = join(dir, "sessions", "A", "x.jsonl");
    seed(session, "id");
    const sibling = join(dirname(session), "stuck.jsonl"),
      artifacts = join(dirname(session), "subagent-artifacts"),
      meta = join(artifacts, "run_meta.json");
    mkdirSync(artifacts);
    assert.equal(spawnSync("mkfifo", [sibling]).status, 0);
    assert.equal(spawnSync("mkfifo", [meta]).status, 0);
    const events: string[] = [];
    const stop = setReadProbe((e) => {
      if (
        (e.path === sibling || e.path === meta) &&
        (e.kind === "header" || e.kind === "readStart")
      )
        events.push(e.path);
    });
    try {
      const moved = archiveSessionFile(session);
      assert.equal(moved.length, 1);
      assert.equal(existsSync(session), false);
      assert.equal(existsSync(sibling), true);
      assert.equal(existsSync(meta), true);
      assert.deepEqual(events, []);
    } finally {
      stop();
    }
  });
});

test("a sibling swapped to a FIFO after header stat is never read", async () => {
  const { spawnSync } = await import("node:child_process"),
    { renameSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  withAgent((dir) => {
    const parent = join(dir, "sessions", "A", "parent.jsonl"),
      candidate = join(dir, "sessions", "A", "sibling.jsonl");
    seed(parent, "parent");
    seed(candidate, "other");
    let swapped = false;
    const reads: string[] = [];
    const stopRead = setReadProbe((e) => {
      if (e.path === candidate && e.kind === "header") reads.push(e.path);
    });
    const stopGuard = setGuardProbe((e) => {
      if (!swapped && e.kind === "header-before-open" && e.path === candidate) {
        swapped = true;
        renameSync(candidate, `${candidate}.original`);
        assert.equal(spawnSync("mkfifo", [candidate]).status, 0);
      }
    });
    try {
      const moved = archiveSessionFile(parent);
      assert.equal(moved.length, 1);
      assert.equal(swapped, true);
      assert.deepEqual(reads, []);
      assert.equal(existsSync(candidate), true);
    } finally {
      stopGuard();
      stopRead();
    }
  });
});

test("ancestor retarget during primitive discovery never moves the new target", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { unlinkSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  withAgent((dir) => {
    const live = join(dir, "sessions", "real", "x.jsonl"),
      foreign = join(dir, "sessions-archive", "B", "x.jsonl");
    seed(live, "live");
    seed(foreign, "foreign");
    const alias = join(dir, "sessions", "alias");
    symlinkSync(dirname(live), alias);
    const selected = join(alias, "x.jsonl");
    let swapped = false,
      foreignReads = 0;
    const originalRead = fs.readSync,
      originalReadFile = fs.readFileSync,
      target = fs.statSync(foreign);
    fs.readSync = ((fd: number, ...args: any[]) => {
      const st = fs.fstatSync(fd);
      if (st.dev === target.dev && st.ino === target.ino) foreignReads++;
      return (originalRead as any)(fd, ...args);
    }) as typeof fs.readSync;
    fs.readFileSync = ((path: any, ...args: any[]) => {
      try {
        const st =
          typeof path === "number" ? fs.fstatSync(path) : fs.statSync(path);
        if (st.dev === target.dev && st.ino === target.ino) foreignReads++;
      } catch {}
      return (originalReadFile as any)(path, ...args);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    const stop = setGuardProbe((e) => {
      if (!swapped && e.kind === "directory-before-open" && e.path === alias) {
        swapped = true;
        unlinkSync(alias);
        symlinkSync(dirname(foreign), alias);
      }
    });
    try {
      assert.deepEqual(archiveSessionFile(selected), []);
      assert.equal(swapped, true);
      assert.equal(existsSync(live), true);
      assert.equal(existsSync(foreign), true);
      assert.equal(foreignReads, 0);
    } finally {
      stop();
      fs.readSync = originalRead;
      fs.readFileSync = originalReadFile;
      syncBuiltinESMExports();
    }
  });
});

test("conflict replacement records the superseded target and both session paths", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(source, "new");
    seed(target, "old");
    const mutation = beginMutation();
    const moved = archiveSessionFile(source, {
      mutation,
      now: new Date("2025-01-01T00:00:00Z"),
    });
    const result = mutation.endMutation();
    assert.deepEqual(moved, [target]);
    assert.ok(result.touched.includes(source));
    assert.ok(result.touched.includes(target));
    assert.ok(result.touched.some((p) => p.includes(".superseded-")));
  });
});

test("mkdir-only partial failure leaves the warmed live catalog reusable", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "mkdir-partial-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive");
    seed(live, "id");
    mkdirSync(archive, { recursive: true });
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    const mutation = beginMutation();
    const stopGuard = setGuardProbe((e) => {
      if (e.kind === "before-move") throw Error("injected rename failure");
    });
    try {
      assert.throws(
        () => archiveSessionFile(live, { mutation }),
        /injected rename failure/,
      );
    } finally {
      stopGuard();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.deepEqual(result.touched, [join(archive, "A")]);
    invalidateCatalog(catalog, result, [live]);
    let liveReads = 0;
    const stopRead = setReadProbe((e) => {
      if (
        (e.kind === "scan" || e.kind === "readdir") &&
        (e.path === live || e.path === dirname(live))
      )
        liveReads++;
    });
    try {
      assert.equal((await catalog.load("all", "/project")).length, 1);
      assert.equal(liveReads, 0);
    } finally {
      stopRead();
    }
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a target slug retargeted before rename is refused without writing outside", async () => {
  const { renameSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  withAgent((dir) => {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A"),
      outside = join(dir, "outside");
    seed(source, "id");
    mkdirSync(outside);
    let swapped = false;
    const stop = setGuardProbe((e) => {
      if (!swapped && e.kind === "before-move") {
        swapped = true;
        renameSync(archive, `${archive}-old`);
        symlinkSync(outside, archive);
      }
    });
    try {
      assert.throws(
        () => archiveSessionFile(source),
        /source or destination changed/,
      );
      assert.equal(swapped, true);
      assert.equal(existsSync(source), true);
      assert.equal(existsSync(join(outside, "x.jsonl")), false);
    } finally {
      stop();
    }
  });
});

test("restore rechecks a target slug retargeted before the rename", async () => {
  const { renameSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  withAgent((dir) => {
    const archive = join(dir, "sessions-archive", "A", "x.jsonl"),
      live = join(dir, "sessions", "A"),
      outside = join(dir, "outside");
    seed(archive, "id");
    mkdirSync(outside);
    let swapped = false;
    const stop = setGuardProbe((e) => {
      if (!swapped && e.kind === "before-move") {
        swapped = true;
        renameSync(live, `${live}-old`);
        symlinkSync(outside, live);
      }
    });
    try {
      assert.throws(
        () => restoreSessionFile(archive),
        /source or destination changed/,
      );
      assert.equal(swapped, true);
      assert.equal(existsSync(archive), true);
      assert.equal(existsSync(join(outside, "x.jsonl")), false);
    } finally {
      stop();
    }
  });
});

test("successful current-session SDK rename records the live inode even with unchanged fingerprint", async () => {
  const { renameSession } = await import("../../src/commands.ts"),
    { utimesSync, statSync } = await import("node:fs");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "id");
    const before = statSync(file),
      original = readFileSync(file, "utf8"),
      newText = original.replace('"id":"id"', '"id":"ix"');
    const ctx = {
      sessionManager: { getSessionFile: () => file },
      ui: { notify() {} },
      cwd: "/project",
    } as any;
    const pi = {
      setSessionName: () => {
        writeFileSync(file, newText);
        utimesSync(file, before.atime, before.mtime);
      },
    } as any;
    const record = {
      info: {
        path: file,
        id: "id",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      archiveDate: new Date(),
    };
    let touched: string[] = [];
    assert.equal(
      renameSession(pi, ctx, record, "name", (r) => {
        touched = r.touched;
      }),
      true,
    );
    assert.ok(touched.includes(file));
    assert.equal(statSync(file).size, before.size);
  });
});

test("uncertain SDK rename failure triggers conservative invalidation even at the same fingerprint", async () => {
  const { renameSession } = await import("../../src/commands.ts"),
    { utimesSync, statSync } = await import("node:fs");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "id");
    const before = statSync(file),
      text = readFileSync(file, "utf8");
    const ctx = {
      sessionManager: { getSessionFile: () => file },
      ui: { notify() {} },
      cwd: "/project",
    } as any;
    const pi = {
      setSessionName: () => {
        writeFileSync(file, text.replace('"id":"id"', '"id":"ix"'));
        utimesSync(file, before.atime, before.mtime);
        throw Error("injected");
      },
    } as any;
    const record = {
      info: {
        path: file,
        id: "id",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      archiveDate: new Date(),
    };
    let uncertain = false;
    assert.equal(
      renameSession(pi, ctx, record, "name", (r) => {
        uncertain = r.mutationUncertain;
      }),
      false,
    );
    assert.equal(uncertain, true);
    assert.equal(statSync(file).size, before.size);
  });
});

test("rename logs pre-open failure as no-op and post-truncation failure as touched", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { renameSessionFile } = await import("../../src/rename.ts");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "id");
    const original = readFileSync(file, "utf8");
    const first = beginMutation();
    let stop = setGuardProbe((e) => {
      if (e.kind === "rename-before-sdk-open") throw Error("read fail");
    });
    try {
      assert.throws(() => renameSessionFile(file, "name", first), /read fail/);
    } finally {
      stop();
    }
    const unchanged = first.endMutation();
    assert.equal(unchanged.performed, false);
    assert.deepEqual(unchanged.touched, []);
    assert.equal(readFileSync(file, "utf8"), original);
    const second = beginMutation();
    stop = setGuardProbe((e) => {
      if (e.kind === "rename-before-sdk-open") {
        writeFileSync(file, "");
        throw Error("truncate fail");
      }
    });
    try {
      assert.throws(
        () => renameSessionFile(file, "name", second),
        /truncate fail/,
      );
    } finally {
      stop();
    }
    const changed = second.endMutation();
    assert.equal(changed.performed, true);
    assert.equal(changed.partial, true);
    assert.ok(changed.touched.includes(file));
  });
});

test("SDK open guard accepts long headers and malformed leading lines", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts"),
    { resolveResumeTarget } = await import("../../src/commands.ts");
  withAgent((dir) => {
    for (const leading of ["", "{broken}\n"]) {
      const file = join(
        dir,
        "sessions",
        "A",
        leading ? "leading.jsonl" : "long.jsonl",
      );
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        leading +
          JSON.stringify({
            type: "session",
            version: 3,
            id: "valid",
            cwd: "/project",
            timestamp: "2025-01-01",
            padding: "x".repeat(8000),
          }) +
          "\n",
      );
      const record = {
        info: {
          path: file,
          id: "valid",
          cwd: "/project",
          created: new Date(),
          modified: new Date(),
          messageCount: 0,
          firstMessage: "",
          allMessagesText: "",
        },
        archived: false,
        archiveDate: new Date(),
      };
      assert.equal(resolveResumeTarget(record).target, file);
      assert.equal(renameSessionFile(file, "renamed"), true);
    }
  });
});

test("replayed continuation repairs the archived terminating newline before unlink", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(target, "id");
    mkdirSync(dirname(source), { recursive: true });
    const m1 = '{"type":"message","id":"m1","parentId":null}',
      m2 = '{"type":"message","id":"m2","parentId":"m1"}';
    writeFileSync(target, readFileSync(target, "utf8") + m1 + "\n" + m2);
    writeFileSync(source, m2 + "\n");
    const mutation = beginMutation();
    assert.deepEqual(archiveSessionFile(source, { mutation }), [target]);
    const result = mutation.endMutation();
    assert.ok(result.touched.includes(target));
    assert.ok(readFileSync(target, "utf8").endsWith("\n"));
    assert.equal(existsSync(source), false);
  });
});

test("legacy SDK rewrite followed by append failure invalidates a warm catalog", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { renameSessionFile } = await import("../../src/rename.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-rename-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 1,
        id: "legacy",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n",
    );
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("all", "/project", { sources: ["live"] })).length,
      1,
    );
    const before = readFileSync(file, "utf8");
    const mutation = beginMutation(),
      stop = setGuardProbe((e) => {
        if (e.kind === "rename-before-sdk-append") throw Error("append failed");
      });
    try {
      assert.throws(
        () => renameSessionFile(file, "new", mutation),
        /append failed/,
      );
    } finally {
      stop();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.notEqual(readFileSync(file, "utf8"), before);
    invalidateCatalog(catalog, result);
    const after = await catalog.load("all", "/project", { sources: ["live"] });
    assert.equal(after.length, 1);
    assert.equal(after[0]?.rawId, "legacy");
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delete command reports a protected companion instead of claiming it is the active root", async () => {
  const { deleteSession } = await import("../../src/commands.ts");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "id");
    const artifacts = join(dirname(file), "subagent-artifacts");
    mkdirSync(artifacts);
    writeFileSync(
      join(artifacts, "r_meta.json"),
      JSON.stringify({ parentSessionId: "x" }),
    );
    const transcript = join(artifacts, "r_transcript.jsonl");
    writeFileSync(transcript, "protected");
    const notices: string[] = [];
    const ctx = {
      sessionManager: { getSessionFile: () => transcript },
      ui: { notify: (m: string) => notices.push(m) },
      cwd: "/project",
    } as any;
    const record = {
      info: {
        path: file,
        id: "id",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      archiveDate: new Date(),
    };
    assert.equal(deleteSession(ctx, record).refused, true);
    assert.ok(notices.some((m) => /protected/i.test(m)));
    assert.ok(existsSync(file));
    assert.ok(existsSync(transcript));
  });
});

test("archive command warns with actual count after a descendant move fails", async () => {
  const { toggleArchive } = await import("../../src/commands.ts");
  const { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "partial-notice-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions", "A", "parent.jsonl"),
      child = join(dir, "sessions", "A", "child.jsonl");
    seed(root, "parent");
    seed(child, "child");
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: root })}\n`,
    );
    const notices: string[] = [],
      ctx = {
        sessionManager: { getSessionFile: () => undefined },
        ui: { notify: (m: string) => notices.push(m) },
        cwd: "/project",
      } as any;
    const record = {
      info: {
        path: root,
        id: "parent",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      archiveDate: new Date(),
    };
    const stop = setGuardProbe((e) => {
      if (e.kind === "before-move" && e.path === child)
        throw Error("injected child failure");
    });
    try {
      const result = await toggleArchive({} as any, ctx, record);
      assert.equal(result.moved.length, 1);
      assert.ok(
        notices.some((m) =>
          /Archived 1 sessions; some sessions could not be moved/.test(m),
        ),
      );
      assert.ok(existsSync(child));
    } finally {
      stop();
    }
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive command reports a mixed descendant continuation conflict with the actual count", async () => {
  const { toggleArchive } = await import("../../src/commands.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "conflict-notice-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions", "A", "parent.jsonl"),
      child = join(dir, "sessions", "A", "child.jsonl"),
      target = join(dir, "sessions-archive", "A", "child.jsonl");
    seed(root, "parent");
    seed(child, "child");
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: root })}\n`,
    );
    seed(target, "archived");
    const notices: string[] = [],
      ctx = {
        sessionManager: { getSessionFile: () => undefined },
        ui: { notify: (m: string) => notices.push(m) },
        cwd: "/project",
      } as any;
    const record = {
      info: {
        path: root,
        id: "parent",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      archiveDate: new Date(),
    };
    const stop = setGuardProbe((e) => {
      if (e.kind === "before-move" && e.path === root)
        writeFileSync(child, "{broken\n");
    });
    try {
      const result = await toggleArchive({} as any, ctx, record);
      assert.equal(result.moved.length, 1);
      assert.ok(
        notices.some((m) =>
          /Archived 1 sessions;.*continuation conflict/.test(m),
        ),
      );
      assert.ok(existsSync(child));
      assert.ok(existsSync(target));
    } finally {
      stop();
    }
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rename append boundary rejects a replaced canonical file", async () => {
  const fs = (await import("node:fs")).default,
    { renameSessionFile } = await import("../../src/rename.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "x.jsonl"),
      aside = join(dir, "sessions", "A", "old.jsonl");
    seed(file, "id");
    const replacement = '{"replacement":true}\n';
    const stop = setGuardProbe((e) => {
      if (e.kind === "rename-before-sdk-append") {
        fs.renameSync(file, aside);
        fs.writeFileSync(file, replacement);
      }
    });
    const mutation = beginMutation();
    try {
      assert.equal(renameSessionFile(file, "new", mutation), false);
    } finally {
      stop();
    }
    assert.equal(mutation.endMutation().refusal, "invalid-destination");
    assert.equal(fs.readFileSync(file, "utf8"), replacement);
    assert.doesNotMatch(fs.readFileSync(aside, "utf8"), /"name":"new"/);
  });
});

test("current-session rename rechecks selected and SDK identities after sidecar preflight", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { renameSession } = await import("../../src/commands.ts"),
    { rebuildSidecarSync } = await import("../../src/fork/archive-sidecar.ts"),
    unlink = fs.unlinkSync;
  withAgent((dir) => {
    const current = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "B", "x.jsonl"),
      aside = join(dir, "sessions", "A", "old.jsonl");
    seed(current, "id");
    mkdirSync(dirname(archived), { recursive: true });
    fs.linkSync(current, archived);
    assert.equal(rebuildSidecarSync(archived).status, "written");
    let sdkCalled = false,
      swapped = false;
    const record = {
        info: {
          path: current,
          id: "id",
          cwd: "/project",
          created: new Date(),
          modified: new Date(),
          messageCount: 0,
          firstMessage: "",
          allMessagesText: "",
        },
        archived: false,
        archiveDate: new Date(),
      },
      ctx = {
        sessionManager: { getSessionFile: () => current },
        ui: { notify() {} },
        cwd: "/project",
      } as any;
    fs.unlinkSync = ((path: import("node:fs").PathLike) => {
      if (
        !swapped &&
        String(path).includes("/proc/self/fd/") &&
        String(path).endsWith("x.meta.json")
      ) {
        swapped = true;
        fs.renameSync(current, aside);
        fs.writeFileSync(current, '{"replacement":true}\n');
      }
      return unlink(path);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      assert.equal(
        renameSession(
          {
            setSessionName: () => {
              sdkCalled = true;
            },
          } as any,
          ctx,
          record,
          "New",
        ),
        false,
      );
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(swapped, true);
    assert.equal(sdkCalled, false);
    assert.equal(fs.readFileSync(current, "utf8"), '{"replacement":true}\n');
    assert.ok(fs.existsSync(aside));
  });
});

test("independent browser-aliased session is preserved and delete reports refusal", async () => {
  const { deleteSession } = await import("../../src/commands.ts"),
    { planSubtree } = await import("../../src/fork/subtree-plan.ts");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "victim.jsonl.jsonl"),
      victim = join(dir, "sessions", "B", "victim.jsonl");
    seed(file, "selected");
    seed(victim, "other");
    symlinkSync(
      dirname(victim),
      join(dirname(file), ".pi-agent-browser-artifacts"),
    );
    const original = readFileSync(victim);
    assert.deepEqual(planSubtree(file, "delete"), {
      kind: "refused",
      reason: "invalid-destination",
    });
    const notices: string[] = [];
    const ctx = {
      sessionManager: { getSessionFile: () => undefined },
      ui: { notify: (m: string) => notices.push(m) },
      cwd: "/project",
    } as any;
    const record = {
      info: {
        path: file,
        id: "selected",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      archiveDate: new Date(),
    };
    const result = deleteSession(ctx, record);
    assert.equal(result.refused, true);
    assert.ok(notices.some((m) => /invalid session destination/i.test(m)));
    assert.ok(existsSync(file));
    assert.deepEqual(readFileSync(victim), original);
  });
});

test("fallback delete refuses a replacement planted by unsuccessful trash", async () => {
  const { renameSync } = await import("node:fs"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "x.jsonl"),
      saved = join(dir, "saved.jsonl");
    seed(file, "original");
    const mutation = beginMutation();
    const result = deleteSessionFile(file, {
      mutation,
      ops: {
        trash: () => {
          renameSync(file, saved);
          seed(file, "replacement");
          return false;
        },
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    const detail = mutation.endMutation();
    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.failed, [file]);
    assert.equal(detail.refusal, "invalid-destination");
    assert.equal(detail.partial, true);
    assert.match(readFileSync(file, "utf8"), /replacement/);
    assert.match(readFileSync(saved, "utf8"), /original/);
  });
});

test("direct primitives and real shutdown refuse overlapping roots without reading sessions or changing pending", async () => {
  const { setPending, readPending } = await import("../../src/state.ts"),
    { default: plugin } = await import("../../src/index.ts"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts"),
    { default: fs } = await import("node:fs"),
    { syncBuiltinESMExports } = await import("node:module");
  withAgent((dir) => {
    const archive = join(dir, "sessions-archive", "A", "x.jsonl"),
      liveRoot = join(dir, "sessions"),
      sidecar = join(dir, "sessions-archive", "A", "x.meta.json");
    seed(archive, "id");
    writeFileSync(sidecar, "sidecar marker");
    setPending("sdk", {
      path: join(liveRoot, "A", "x.jsonl"),
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const beforePending = JSON.stringify(readPending()),
      beforeFile = readFileSync(archive),
      beforeSidecar = readFileSync(sidecar);
    symlinkSync(join(dir, "sessions-archive"), liveRoot);
    const events: string[] = [],
      notices: string[] = [];
    const stop = setReadProbe((e) => events.push(e.kind));
    const open = fs.openSync,
      read = fs.readFileSync,
      enumerate = fs.readdirSync;
    const calls: string[] = [];
    fs.openSync = ((path: any, ...args: any[]) => {
      if (
        String(path).startsWith(liveRoot) ||
        String(path).startsWith(join(dir, "sessions-archive"))
      )
        calls.push(`open:${path}`);
      return (open as any)(path, ...args);
    }) as typeof fs.openSync;
    fs.readFileSync = ((path: any, ...args: any[]) => {
      if (
        String(path).startsWith(liveRoot) ||
        String(path).startsWith(join(dir, "sessions-archive"))
      )
        calls.push(`read:${path}`);
      return (read as any)(path, ...args);
    }) as typeof fs.readFileSync;
    fs.readdirSync = ((path: any, ...args: any[]) => {
      if (
        String(path).startsWith(liveRoot) ||
        String(path).startsWith(join(dir, "sessions-archive"))
      )
        calls.push(`readdir:${path}`);
      return (enumerate as any)(path, ...args);
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    try {
      assert.deepEqual(archiveSessionFile(join(liveRoot, "A", "x.jsonl")), []);
      assert.deepEqual(restoreSessionFile(archive), []);
      assert.equal(deleteSessionFile(archive).refused, true);
      const handlers = new Map<string, Function>();
      plugin({
        registerCommand() {},
        registerTool() {},
        on: (n: string, f: Function) => handlers.set(n, f),
      } as never);
      handlers.get("session_shutdown")!(
        { reason: "quit" },
        {
          sessionManager: {
            getSessionId: () => "sdk",
            getSessionFile: () => join(liveRoot, "A", "x.jsonl"),
          },
          ui: { notify: (m: string) => notices.push(m) },
        },
      );
      assert.ok(notices.some((m) => /overlap/i.test(m)));
      assert.deepEqual(events, []);
      assert.deepEqual(calls, []);
    } finally {
      fs.openSync = open;
      fs.readFileSync = read;
      fs.readdirSync = enumerate;
      syncBuiltinESMExports();
      stop();
    }
    assert.deepEqual(readFileSync(archive), beforeFile);
    assert.deepEqual(readFileSync(sidecar), beforeSidecar);
    assert.equal(JSON.stringify(readPending()), beforePending);
  });
});

test("escaping artifact directory is neither enumerated nor read in any destructive operation", async () => {
  const { default: fs } = await import("node:fs"),
    { syncBuiltinESMExports } = await import("node:module"),
    { planSubtree } = await import("../../src/fork/subtree-plan.ts");
  for (const operation of ["archive", "restore", "delete"] as const)
    withAgent((dir) => {
      const file = join(
          dir,
          operation === "restore" ? "sessions-archive" : "sessions",
          "A",
          "x.jsonl",
        ),
        outside = join(dir, "outside");
      seed(file, "id");
      mkdirSync(outside);
      const marker = join(outside, "r_meta.json");
      writeFileSync(marker, JSON.stringify({ parentSessionId: "x" }));
      symlinkSync(outside, join(dirname(file), "subagent-artifacts"));
      const before = readFileSync(file),
        markerBefore = readFileSync(marker),
        calls: string[] = [];
      const open = fs.openSync,
        readdir = fs.readdirSync,
        read = fs.readFileSync;
      fs.openSync = ((p: any, ...args: any[]) => {
        if (String(p).startsWith(outside)) calls.push(`open:${p}`);
        return (open as any)(p, ...args);
      }) as typeof fs.openSync;
      fs.readdirSync = ((p: any, ...args: any[]) => {
        if (String(p).startsWith(outside)) calls.push(`readdir:${p}`);
        return (readdir as any)(p, ...args);
      }) as typeof fs.readdirSync;
      fs.readFileSync = ((p: any, ...args: any[]) => {
        if (String(p).startsWith(outside)) calls.push(`read:${p}`);
        return (read as any)(p, ...args);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      try {
        assert.deepEqual(planSubtree(file, operation), {
          kind: "refused",
          reason: "invalid-destination",
        });
        if (operation === "archive")
          assert.deepEqual(archiveSessionFile(file), []);
        else if (operation === "restore")
          assert.deepEqual(restoreSessionFile(file), []);
        else assert.equal(deleteSessionFile(file).refused, true);
        assert.deepEqual(calls, []);
      } finally {
        fs.openSync = open;
        fs.readdirSync = readdir;
        fs.readFileSync = read;
        syncBuiltinESMExports();
      }
      assert.deepEqual(readFileSync(file), before);
      assert.deepEqual(readFileSync(marker), markerBefore);
    });
});

test("FIFO sibling and metadata never reach actual open or read calls under bounded execution", async () => {
  const { spawnSync, execFileSync } = await import("node:child_process"),
    { pathToFileURL } = await import("node:url"),
    { resolve } = await import("node:path");
  for (const operation of ["archive", "delete"] as const)
    withAgent((dir) => {
      const file = join(dir, "sessions", "A", "x.jsonl"),
        fifo = join(dirname(file), "fifo.jsonl"),
        artifacts = join(dirname(file), "subagent-artifacts"),
        meta = join(artifacts, "r_meta.json");
      seed(file, "id");
      mkdirSync(artifacts);
      assert.equal(spawnSync("mkfifo", [fifo, meta]).status, 0);
      const archiveUrl = pathToFileURL(resolve("src/archive.ts")).href,
        deleteUrl = pathToFileURL(resolve("src/delete.ts")).href,
        planUrl = pathToFileURL(resolve("src/fork/subtree-plan.ts")).href;
      const script = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const forbidden=new Set(${JSON.stringify([fifo, meta])});let calls=[];for(const k of ['openSync','readFileSync']){const original=fs[k];fs[k]=function(p,...args){if(forbidden.has(String(p)))calls.push(k+':'+p);return original.call(this,p,...args)}}syncBuiltinESMExports();const a=await import(${JSON.stringify(archiveUrl)}),d=await import(${JSON.stringify(deleteUrl)}),p=await import(${JSON.stringify(planUrl)});p.planSubtree(${JSON.stringify(file)},${JSON.stringify(operation)});if(${JSON.stringify(operation)}==='archive')a.archiveSessionFile(${JSON.stringify(file)});else d.deleteSessionFile(${JSON.stringify(file)},{ops:{trash:()=>false,remove:p=>fs.rmSync(p,{recursive:true,force:true})}});console.log(JSON.stringify(calls));`;
      const output = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          encoding: "utf8",
          timeout: 30000,
          env: { ...process.env, PI_CODING_AGENT_DIR: dir },
        },
      );
      assert.deepEqual(JSON.parse(output.trim()), []);
    });
});

test("fresh managed current session can arm archive before first write and archive at shutdown", async () => {
  const { deferArchive } = await import("../../src/commands.ts"),
    { readPending } = await import("../../src/state.ts"),
    { default: plugin } = await import("../../src/index.ts");
  withAgent((dir) => {
    const file = join(dir, "sessions", "A", "fresh.jsonl"),
      notices: string[] = [];
    const ctx = {
      cwd: "/project",
      sessionManager: {
        getSessionFile: () => file,
        getSessionId: () => "sdk-id",
      },
      ui: { notify: (m: string) => notices.push(m) },
    };
    assert.equal(existsSync(file), false);
    assert.equal(deferArchive({} as never, ctx as never), true);
    assert.equal(readPending()["sdk-id"]?.path, file);
    seed(file, "sdk-id");
    const handlers = new Map<string, Function>();
    plugin({
      registerCommand() {},
      registerTool() {},
      on: (name: string, handler: Function) => handlers.set(name, handler),
      getSessionName: () => undefined,
    } as never);
    handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.equal(existsSync(file), false);
    assert.equal(
      existsSync(join(dir, "sessions-archive", "A", "fresh.jsonl")),
      true,
    );
    assert.equal(readPending()["sdk-id"], undefined);
  });
});

test("session disguised as metadata is rejected before any JSONL fd open or read", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { planSubtree } = await import("../../src/fork/subtree-plan.ts");
  for (const operation of ["archive", "restore", "delete"] as const)
    withAgent((dir) => {
      const root = operation === "restore" ? "sessions-archive" : "sessions",
        file = join(dir, root, "A", "x.jsonl"),
        victim = join(dir, root, "B", "unrelated.jsonl"),
        meta = join(dirname(file), "subagent-artifacts", "r_meta.json");
      seed(file, "id");
      seed(victim, "victim");
      fs.appendFileSync(victim, "x".repeat(1024 * 1024));
      mkdirSync(dirname(meta));
      symlinkSync(victim, meta);
      const before = readFileSync(victim),
        open = fs.openSync,
        read = fs.readFileSync,
        fdSet = new Set<number>(),
        calls: string[] = [];
      fs.openSync = ((path: any, ...args: any[]) => {
        const fd = (open as any)(path, ...args);
        if (String(path) === victim) {
          fdSet.add(fd);
          calls.push("open");
        }
        return fd;
      }) as typeof fs.openSync;
      fs.readFileSync = ((path: any, ...args: any[]) => {
        if (fdSet.has(path) || String(path) === victim) calls.push("read");
        return (read as any)(path, ...args);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      try {
        assert.deepEqual(planSubtree(file, operation), {
          kind: "refused",
          reason: "invalid-destination",
        });
        if (operation === "archive")
          assert.deepEqual(archiveSessionFile(file), []);
        else if (operation === "restore")
          assert.deepEqual(restoreSessionFile(file), []);
        else assert.equal(deleteSessionFile(file).refused, true);
        assert.deepEqual(calls, []);
      } finally {
        fs.openSync = open;
        fs.readFileSync = read;
        syncBuiltinESMExports();
      }
      assert.deepEqual(readFileSync(victim), before);
      assert.equal(existsSync(file), true);
    });
});

test("partial trash followed by successful fallback logs each deletion once and stays partial", async () => {
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const parent = join(dir, "sessions", "A", "p.jsonl"),
      child = join(dir, "sessions", "A", "c.jsonl");
    seed(parent, "p");
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "c", cwd: "/project", timestamp: "2025-01-01", parentSession: parent })}\n`,
    );
    const mutation = beginMutation(),
      result = deleteSessionFile(parent, {
        mutation,
        ops: {
          trash: (paths) => {
            rmSync(paths[0]!, { force: true });
            return false;
          },
          remove: (path) => rmSync(path, { recursive: true, force: true }),
        },
      }),
      log = mutation.endMutation();
    assert.equal(result.refused, false);
    assert.deepEqual(new Set(result.deleted), new Set([parent, child]));
    assert.equal(result.deleted.length, 2);
    assert.equal(log.performed, true);
    assert.equal(log.partial, true);
    assert.deepEqual(new Set(log.touched), new Set([parent, child]));
    assert.equal(log.successfulSessions.length, 2);
  });
});

test("hard-linked companion metadata never reads a session inode", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { planSubtree } = await import("../../src/fork/subtree-plan.ts");
  for (const operation of ["archive", "restore", "delete"] as const)
    withAgent((dir) => {
      const tree = operation === "restore" ? "sessions-archive" : "sessions",
        file = join(dir, tree, "A", "x.jsonl"),
        victim = join(dir, tree, "B", "other.jsonl"),
        metadata = join(dirname(file), "subagent-artifacts", "r_meta.json");
      seed(file, "id");
      seed(victim, "other");
      mkdirSync(dirname(metadata));
      fs.linkSync(victim, metadata);
      const inode = fs.statSync(victim),
        open = fs.openSync,
        read = fs.readFileSync,
        readSync = fs.readSync,
        opened = new Set<number>(),
        reads: string[] = [];
      fs.openSync = ((p: any, ...args: any[]) => {
        const fd = (open as any)(p, ...args);
        const st = fs.fstatSync(fd);
        if (st.dev === inode.dev && st.ino === inode.ino) opened.add(fd);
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
        assert.deepEqual(planSubtree(file, operation), {
          kind: "refused",
          reason: "invalid-destination",
        });
        if (operation === "archive")
          assert.deepEqual(archiveSessionFile(file), []);
        else if (operation === "restore")
          assert.deepEqual(restoreSessionFile(file), []);
        else assert.equal(deleteSessionFile(file).refused, true);
        assert.deepEqual(reads, []);
        assert.equal(opened.size, 0);
      } finally {
        fs.openSync = open;
        fs.readFileSync = read;
        fs.readSync = readSync;
        syncBuiltinESMExports();
      }
    });
});

test("guarded JSONL and companion metadata stop before the next block after leaving their tree", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { planSubtree } = await import("../../src/fork/subtree-plan.ts");
  for (const mode of [
    "continuation",
    "metadata-plan",
    "metadata-execute",
  ] as const)
    withAgent((dir) => {
      const live = join(dir, "sessions", "A", "x.jsonl"),
        archive = join(dir, "sessions-archive", "A", "x.jsonl"),
        artifacts = join(dirname(live), "subagent-artifacts"),
        metadata = join(artifacts, "r_meta.json"),
        outside = join(dir, "moved-outside");
      seed(archive, "id");
      let watched: string, before: Buffer, moveDir: string;
      if (mode === "continuation") {
        mkdirSync(dirname(live), { recursive: true });
        writeFileSync(
          live,
          `${JSON.stringify({ type: "message", id: "tail", parentId: "m", message: { role: "user", content: "x".repeat(200000) } })}\n`,
        );
        watched = live;
        before = readFileSync(live);
        moveDir = dirname(live);
      } else {
        seed(live, "id");
        mkdirSync(artifacts);
        writeFileSync(
          metadata,
          JSON.stringify({ parentSessionId: "x", padding: "x".repeat(200000) }),
        );
        watched = metadata;
        before = readFileSync(metadata);
        moveDir = artifacts;
      }
      const liveBefore =
          mode === "continuation" ? undefined : readFileSync(live),
        archiveBefore = readFileSync(archive),
        read = fs.readSync;
      let moved = false,
        watchedFd = -1,
        lateReads = 0;
      fs.readSync = ((fd: any, ...args: any[]) => {
        if (moved && fd === watchedFd) lateReads++;
        return (read as any)(fd, ...args);
      }) as typeof fs.readSync;
      syncBuiltinESMExports();
      const stop = setGuardProbe((e) => {
        if (
          !moved &&
          e.kind === "guarded-read-after-block" &&
          e.path === watched
        ) {
          moved = true;
          watchedFd = e.fd;
          fs.renameSync(moveDir, outside);
        }
      });
      try {
        if (mode === "continuation")
          assert.throws(() => archiveSessionFile(live), /Descriptor left/);
        else if (mode === "metadata-plan")
          assert.deepEqual(planSubtree(live, "archive"), {
            kind: "refused",
            reason: "invalid-destination",
          });
        else assert.deepEqual(archiveSessionFile(live), []);
        assert.equal(moved, true);
        assert.equal(lateReads, 0);
      } finally {
        stop();
        fs.readSync = read;
        syncBuiltinESMExports();
      }
      assert.deepEqual(readFileSync(archive), archiveBefore);
      assert.deepEqual(
        readFileSync(
          join(outside, mode === "continuation" ? "x.jsonl" : "r_meta.json"),
        ),
        before,
      );
      if (liveBefore) assert.deepEqual(readFileSync(live), liveBefore);
    });
});

test("unsafe restore ancestors agree in plan and execution and preserve sidecars; safe missing slug restores", async () => {
  const { planSubtree } = await import("../../src/fork/subtree-plan.ts"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts"),
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  for (const targetTree of ["sessions-archive", "sessions"] as const)
    withAgent((dir) => {
      const source = join(dir, "sessions-archive", "A", "x.jsonl"),
        targetDir = join(dir, targetTree, "B"),
        dest = join(targetDir, "x.jsonl");
      seed(source, "archive");
      const side = sidecarPath(source);
      assert.equal(rebuildSidecarSync(source).status, "written");
      mkdirSync(targetDir, { recursive: true });
      mkdirSync(join(dir, "sessions"), { recursive: true });
      symlinkSync(targetDir, join(dir, "sessions", "A"));
      const data = readFileSync(source),
        metadata = readFileSync(side);
      assert.deepEqual(planSubtree(source, "restore"), {
        kind: "refused",
        reason: "invalid-destination",
      });
      const mutation = beginMutation();
      assert.deepEqual(restoreSessionFile(source, { mutation }), []);
      assert.equal(mutation.endMutation().refusal, "invalid-destination");
      assert.deepEqual(readFileSync(source), data);
      assert.deepEqual(readFileSync(side), metadata);
      assert.equal(existsSync(dest), false);
    });
  withAgent((dir) => {
    const source = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(source, "archive");
    assert.equal(rebuildSidecarSync(source).status, "written");
    assert.equal(planSubtree(source, "restore").kind, "ok");
    const destination = join(dir, "sessions", "A", "x.jsonl");
    assert.deepEqual(restoreSessionFile(source), [destination]);
    assert.equal(existsSync(destination), true);
  });
});

test("direct cross-tree source rejection preserves source destination and sidecar bytes", async () => {
  const { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  withAgent((dir) => {
    const source = join(dir, "sessions-archive", "B", "x.jsonl"),
      alias = join(dir, "sessions", "cross"),
      destination = join(dir, "sessions-archive", "cross", "x.jsonl");
    seed(source, "id");
    assert.equal(rebuildSidecarSync(source).status, "written");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(dirname(source), alias);
    const json = readFileSync(source),
      meta = readFileSync(sidecarPath(source));
    const mutation = beginMutation();
    assert.deepEqual(
      archiveSessionFile(join(alias, "x.jsonl"), { mutation }),
      [],
    );
    assert.equal(mutation.endMutation().refusal, "invalid-destination");
    assert.deepEqual(readFileSync(source), json);
    assert.deepEqual(readFileSync(sidecarPath(source)), meta);
    assert.equal(existsSync(destination), false);
  });
});

test("direct continuation rejects overlapping roots before any JSONL or metadata content read", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { appendIfContinuation } = await import("../../src/archive.ts"),
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  withAgent((dir) => {
    const archive = join(dir, "sessions-archive", "A", "x.jsonl"),
      nested = join(dir, "sessions-archive", "nested"),
      physicalFragment = join(nested, "A", "x.jsonl"),
      fragment = join(dir, "sessions", "A", "x.jsonl");
    seed(archive, "id");
    fs.appendFileSync(
      archive,
      `${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "base" } })}\n`,
    );
    assert.equal(rebuildSidecarSync(archive).status, "written");
    mkdirSync(dirname(physicalFragment), { recursive: true });
    writeFileSync(
      physicalFragment,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "assistant", content: "tail" } })}\n`,
    );
    symlinkSync(nested, join(dir, "sessions"));
    const meta = sidecarPath(archive),
      before = [
        readFileSync(archive),
        readFileSync(physicalFragment),
        readFileSync(meta),
      ],
      inodes = [archive, physicalFragment, meta].map((p) => {
        const s = fs.statSync(p);
        return `${s.dev}:${s.ino}`;
      }),
      r = fs.readSync,
      rf = fs.readFileSync;
    let reads = 0;
    const count = (p: any) => {
      try {
        const s = typeof p === "number" ? fs.fstatSync(p) : fs.statSync(p);
        if (inodes.includes(`${s.dev}:${s.ino}`)) reads++;
      } catch {}
    };
    fs.readSync = ((fd: number, ...args: any[]) => {
      count(fd);
      return (r as any)(fd, ...args);
    }) as typeof fs.readSync;
    fs.readFileSync = ((p: any, ...args: any[]) => {
      count(p);
      return (rf as any)(p, ...args);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => appendIfContinuation(fragment, archive), /overlap/i);
      assert.equal(reads, 0);
    } finally {
      fs.readSync = r;
      fs.readFileSync = rf;
      syncBuiltinESMExports();
    }
    assert.deepEqual(
      [
        readFileSync(archive),
        readFileSync(physicalFragment),
        readFileSync(meta),
      ],
      before,
    );
  });
});

test("header-boundary alias retarget refuses planning and execution before reading replacement inode", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { planSubtree } = await import("../../src/fork/subtree-plan.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  for (const mode of ["plan", "execute"] as const)
    withAgent((dir) => {
      const a = join(dir, "sessions", "A", "x.jsonl"),
        b = join(dir, "sessions", "B", "x.jsonl"),
        alias = join(dir, "sessions", "alias"),
        selected = join(alias, "x.jsonl");
      seed(a, "a");
      seed(b, "b");
      symlinkSync(dirname(a), alias);
      const beforeA = readFileSync(a),
        beforeB = readFileSync(b),
        target = fs.statSync(b),
        read = fs.readSync,
        readFile = fs.readFileSync;
      let swapped = false,
        reads = 0;
      const count = (p: any) => {
        try {
          const s = typeof p === "number" ? fs.fstatSync(p) : fs.statSync(p);
          if (s.dev === target.dev && s.ino === target.ino) reads++;
        } catch {}
      };
      fs.readSync = ((fd: number, ...args: any[]) => {
        count(fd);
        return (read as any)(fd, ...args);
      }) as typeof fs.readSync;
      fs.readFileSync = ((p: any, ...args: any[]) => {
        count(p);
        return (readFile as any)(p, ...args);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      const stop = setGuardProbe((e) => {
        if (
          !swapped &&
          e.kind === "header-before-open" &&
          e.path === selected
        ) {
          swapped = true;
          fs.unlinkSync(alias);
          fs.symlinkSync(dirname(b), alias);
        }
      });
      try {
        if (mode === "plan")
          assert.deepEqual(planSubtree(selected, "archive"), {
            kind: "refused",
            reason: "invalid-destination",
          });
        else assert.deepEqual(archiveSessionFile(selected), []);
        assert.equal(swapped, true);
        assert.equal(reads, 0);
      } finally {
        stop();
        fs.readSync = read;
        fs.readFileSync = readFile;
        syncBuiltinESMExports();
      }
      assert.deepEqual(readFileSync(a), beforeA);
      assert.deepEqual(readFileSync(b), beforeB);
    });
});
