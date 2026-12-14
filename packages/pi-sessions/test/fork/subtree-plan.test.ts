import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { planSubtree } from "../../src/fork/subtree-plan.ts";
import { archiveSessionFile, restoreSessionFile } from "../../src/archive.ts";
import { deleteSessionFile } from "../../src/delete.ts";
import { beginMutation } from "../../src/fork/mutation-log.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";

function deletionScope() {
  const mutation = beginMutation();
  return { mutation, finish: () => mutation.endMutation() };
}

function seed(file: string, id: string, parent?: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id,
      cwd: "/project",
      timestamp: "2025-01-01",
      ...(parent ? { parentSession: parent } : {}),
    })}\n`,
  );
}
function rootFixture(): {
  dir: string;
  parent: string;
  child: string;
  old: string | undefined;
} {
  const dir = mkdtempSync(join(tmpdir(), "subtree-plan-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const parent = join(dir, "sessions", "A", "parent.jsonl"),
    child = join(dir, "sessions", "A", "child.jsonl");
  seed(parent, "parent");
  seed(child, "child", parent);
  return { dir, parent, child, old };
}
function cleanup(dir: string, old: string | undefined): void {
  if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = old;
  rmSync(dir, { recursive: true, force: true });
}

test("archive and restore plans match the real operation sets", () => {
  const { dir, parent, child, old } = rootFixture();
  try {
    const plan = planSubtree(parent, "archive");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.equal(plan.sessions, 2);
    assert.deepEqual(new Set(plan.paths), new Set([parent, child]));
    const expected = plan.paths
      .map((path) => {
        const st = statSync(path);
        return `${realpathSync(path)}:${st.dev}:${st.ino}`;
      })
      .sort();
    const moved = archiveSessionFile(parent);
    assert.equal(moved.length, 2);
    assert.deepEqual(
      moved
        .map((path) => {
          const st = statSync(path);
          return `${join(dir, "sessions", "A", path.split("/").at(-1)!)}:${st.dev}:${st.ino}`;
        })
        .sort(),
      expected,
    );
    const archived = moved[0]!;
    const restore = planSubtree(archived, "restore");
    assert.equal(restore.kind, "ok");
    if (restore.kind !== "ok") return;
    assert.deepEqual(new Set(restore.paths), new Set(moved));
    const restoreIdentities = restore.paths
      .map((path) => {
        const st = statSync(path);
        return `${realpathSync(path)}:${st.dev}:${st.ino}`;
      })
      .sort();
    const restored = restoreSessionFile(archived);
    assert.equal(restored.length, 2);
    assert.deepEqual(
      restored
        .map((path) => {
          const st = statSync(path);
          return `${join(dir, "sessions-archive", "A", path.split("/").at(-1)!)}:${st.dev}:${st.ino}`;
        })
        .sort(),
      restoreIdentities,
    );
  } finally {
    cleanup(dir, old);
  }
});

test("delete plan counts same-ID twins and excludes transcript companions", () => {
  const { dir, parent, child, old } = rootFixture();
  try {
    const moved = archiveSessionFile(parent);
    seed(parent, "parent");
    seed(child, "child", parent);
    const plan = planSubtree(parent, "delete");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.equal(plan.sessions, 4);
    assert.equal(plan.twins, 2);
    assert.deepEqual(new Set(plan.paths), new Set([parent, child, ...moved]));
    const expectedIdentities = plan.paths
      .map((path) => {
        const st = statSync(path);
        return `${realpathSync(path)}:${st.dev}:${st.ino}`;
      })
      .sort();
    const { mutation, finish } = deletionScope();
    const result = deleteSessionFile(parent, {
      mutation,
      ops: {
        trash: () => false,
        remove: (path) => rmSync(path, { recursive: true, force: true }),
      },
    });
    assert.deepEqual(new Set(result.deleted), new Set(plan.paths));
    assert.deepEqual(
      finish()
        .successfulSessions.map(
          (item) => `${item.canonicalPath}:${item.dev}:${item.ino}`,
        )
        .sort(),
      expectedIdentities,
    );
  } finally {
    cleanup(dir, old);
  }
});

test("current-file deferred and protected decisions use the same physical identity", () => {
  const { dir, parent, old } = rootFixture();
  try {
    assert.deepEqual(planSubtree(parent, "archive", [parent], parent), {
      kind: "deferred",
    });
    assert.deepEqual(planSubtree(parent, "archive", [parent]), {
      kind: "refused",
      reason: "protected",
    });
    assert.deepEqual(planSubtree(parent, "delete", [parent], parent), {
      kind: "refused",
      reason: "current",
    });
  } finally {
    cleanup(dir, old);
  }
});

test("confirmation does one sibling enumeration and no message stream scan", () => {
  const { dir, parent, old } = rootFixture();
  const events: ProbeEvent[] = [];
  const stop = setReadProbe((e) => events.push(e));
  try {
    assert.equal(planSubtree(parent, "archive").kind, "ok");
    assert.equal(
      events.filter((e) => e.kind === "readdir" && e.path === dirname(parent))
        .length,
      1,
    );
    assert.equal(events.filter((e) => e.kind === "scan").length, 0);
  } finally {
    stop();
    cleanup(dir, old);
  }
});

test("protected descendant companion refuses planning and execution for every operation", () => {
  const { dir, parent, child, old } = rootFixture();
  try {
    const protectedFile = join(dirname(child), "child", "sub", "x");
    mkdirSync(dirname(protectedFile), { recursive: true });
    writeFileSync(protectedFile, "keep");
    for (const kind of ["archive", "delete"] as const) {
      assert.deepEqual(planSubtree(parent, kind, [protectedFile]), {
        kind: "refused",
        reason: "protected",
      });
      if (kind === "archive")
        assert.deepEqual(
          archiveSessionFile(parent, { protect: [protectedFile] }),
          [],
        );
      else
        assert.equal(
          deleteSessionFile(parent, { protect: [protectedFile] }).refused,
          true,
        );
      assert.equal(existsSync(parent), true);
      assert.equal(existsSync(child), true);
    }
    const moved = archiveSessionFile(parent);
    const archivedParent = moved.find((p) => p.endsWith("parent.jsonl"))!;
    const archivedProtect = join(dirname(archivedParent), "child", "sub", "x");
    assert.deepEqual(
      planSubtree(archivedParent, "restore", [archivedProtect]),
      { kind: "refused", reason: "protected" },
    );
    assert.deepEqual(
      restoreSessionFile(archivedParent, { protect: [archivedProtect] }),
      [],
    );
  } finally {
    cleanup(dir, old);
  }
});

test("planning ignores FIFO siblings and metadata without opening either", async () => {
  const { spawnSync } = await import("node:child_process");
  const { dir, parent, old } = rootFixture();
  try {
    const sibling = join(dirname(parent), "fifo.jsonl"),
      sibling2 = join(dirname(parent), "fifo2.jsonl"),
      artifacts = join(dirname(parent), "subagent-artifacts"),
      meta = join(artifacts, "run_meta.json");
    mkdirSync(artifacts);
    assert.equal(spawnSync("mkfifo", [sibling, sibling2]).status, 0);
    assert.equal(spawnSync("mkfifo", [meta]).status, 0);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      assert.equal(planSubtree(parent, "archive").kind, "ok");
      assert.equal(
        events.filter(
          (e) =>
            (e.path === sibling || e.path === sibling2 || e.path === meta) &&
            (e.kind === "header" || e.kind === "readStart"),
        ).length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    cleanup(dir, old);
  }
});

test("different-ID twins are not linked by delete and occupied restore is refused", () => {
  const { dir, parent, old } = rootFixture();
  try {
    const archive = join(dir, "sessions-archive", "A", "parent.jsonl");
    seed(archive, "other");
    const del = planSubtree(parent, "delete");
    assert.equal(del.kind, "ok");
    if (del.kind !== "ok") return;
    assert.ok(!del.paths.includes(archive));
    assert.deepEqual(planSubtree(archive, "restore"), {
      kind: "refused",
      reason: "live-exists",
    });
    assert.deepEqual(restoreSessionFile(archive), []);
  } finally {
    cleanup(dir, old);
  }
});

test("hard-linked twin paths remain two independently counted sessions", async () => {
  const { linkSync } = await import("node:fs");
  const { dir, parent, old } = rootFixture();
  try {
    const twin = join(dir, "sessions-archive", "A", "parent.jsonl");
    mkdirSync(dirname(twin), { recursive: true });
    linkSync(parent, twin);
    const plan = planSubtree(parent, "delete");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.equal(plan.sessions, 3);
    assert.equal(plan.twins, 1);
    assert.ok(plan.paths.includes(parent));
    assert.ok(plan.paths.includes(twin));
    const result = deleteSessionFile(parent, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(result.deleted.length, 3);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(twin), false);
  } finally {
    cleanup(dir, old);
  }
});

test("restore plan and execution reject a linked target slug", async () => {
  const { symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "subtree-restore-link-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(archive, "id");
    const live = join(dir, "sessions");
    mkdirSync(join(live, "B"), { recursive: true });
    symlinkSync(join(live, "B"), join(live, "A"));
    assert.deepEqual(planSubtree(archive, "restore"), {
      kind: "refused",
      reason: "invalid-destination",
    });
    assert.deepEqual(restoreSessionFile(archive), []);
    assert.equal(existsSync(archive), true);
    assert.equal(existsSync(join(live, "B", "x.jsonl")), false);
  } finally {
    cleanup(dir, old);
  }
});

test("content-level continuation conflicts are execution exceptions to plan equality", async () => {
  const { readFileSync } = await import("node:fs"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const dir = mkdtempSync(join(tmpdir(), "subtree-conflict-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(target, "id");
    mkdirSync(dirname(source), { recursive: true });
    const m1 = '{"type":"message","id":"m1","parentId":null}',
      m2 = JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        padding: "x".repeat(4 * 1024 * 1024 + 1),
        value: 1,
      }),
      conflict = JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        padding: "x".repeat(4 * 1024 * 1024 + 1),
        value: 2,
      });
    writeFileSync(target, `${readFileSync(target, "utf8")}${m1}\n${m2}\n`);
    writeFileSync(source, `${conflict}\n`);
    const plan = planSubtree(source, "archive");
    assert.equal(plan.kind, "ok");
    const before = readFileSync(target, "utf8"),
      mutation = beginMutation();
    assert.throws(
      () => archiveSessionFile(source, { mutation }),
      /Continuation could not be completed/,
    );
    const log = mutation.endMutation();
    assert.deepEqual(log.conflicts, [source]);
    assert.equal(readFileSync(target, "utf8"), before);
    assert.equal(existsSync(source), true);
  } finally {
    cleanup(dir, old);
  }
});

test("restore excludes the branch whose missing live destination is protected", () => {
  const { dir, parent, child, old } = rootFixture();
  try {
    const moved = archiveSessionFile(parent),
      archivedParent = moved.find((p) => p.endsWith("parent.jsonl"))!,
      archivedChild = moved.find((p) => p.endsWith("child.jsonl"))!;
    const plan = planSubtree(archivedParent, "restore", [child]);
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(plan.paths, [archivedParent]);
    assert.deepEqual(restoreSessionFile(archivedParent, { protect: [child] }), [
      parent,
    ]);
    assert.equal(existsSync(archivedChild), true);
  } finally {
    cleanup(dir, old);
  }
});

test("directory alias plans and executes against the physical slug and descendants", async () => {
  const { symlinkSync } = await import("node:fs");
  const { dir, parent, child, old } = rootFixture();
  try {
    const alias = join(dir, "sessions", "alias");
    symlinkSync(dirname(parent), alias);
    const selected = join(alias, "parent.jsonl");
    const plan = planSubtree(selected, "archive");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(new Set(plan.paths), new Set([parent, child]));
    const moved = archiveSessionFile(selected);
    assert.deepEqual(
      new Set(moved),
      new Set([
        join(dir, "sessions-archive", "A", "parent.jsonl"),
        join(dir, "sessions-archive", "A", "child.jsonl"),
      ]),
    );
  } finally {
    cleanup(dir, old);
  }
});

test("restore and delete differ when a verified live twin already exists", () => {
  const { dir, parent, old } = rootFixture();
  try {
    const moved = archiveSessionFile(parent),
      archive = moved.find((p) => p.endsWith("parent.jsonl"))!;
    seed(parent, "parent");
    assert.deepEqual(planSubtree(archive, "restore"), {
      kind: "refused",
      reason: "live-exists",
    });
    const plan = planSubtree(archive, "delete");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.ok(plan.paths.includes(parent));
    assert.ok(plan.paths.includes(archive));
  } finally {
    cleanup(dir, old);
  }
});

test("a file-level symlink is invalid for both planning and execution", async () => {
  const { symlinkSync } = await import("node:fs");
  const { dir, parent, old } = rootFixture();
  try {
    const alias = join(dirname(parent), "alias.jsonl");
    symlinkSync(parent, alias);
    for (const kind of ["archive", "delete"] as const)
      assert.deepEqual(planSubtree(alias, kind), {
        kind: "refused",
        reason: "invalid-destination",
      });
    assert.deepEqual(archiveSessionFile(alias), []);
    assert.equal(deleteSessionFile(alias).refused, true);
    assert.equal(existsSync(parent), true);
  } finally {
    cleanup(dir, old);
  }
});

test("ambiguous tail IDs remain planned candidates but are refused without data loss", async () => {
  const { readFileSync } = await import("node:fs"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  for (const variant of ["missing", "empty", "duplicate"]) {
    const dir = mkdtempSync(join(tmpdir(), "ambiguous-tail-")),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const source = join(dir, "sessions", "A", "x.jsonl"),
        target = join(dir, "sessions-archive", "A", "x.jsonl");
      seed(target, "id");
      mkdirSync(dirname(source), { recursive: true });
      const m1 = JSON.stringify({ type: "message", id: "m1", parentId: null }),
        id = variant === "empty" ? "" : "m2";
      const entry = JSON.stringify({
        type: "message",
        ...(variant === "missing" ? {} : { id }),
        parentId: "m1",
        padding: "x".repeat(4 * 1024 * 1024 + 1),
      });
      writeFileSync(target, `${readFileSync(target, "utf8")}${m1}\n`);
      writeFileSync(
        source,
        `${entry}\n${variant === "duplicate" ? `${entry}\n` : ""}`,
      );
      const beforeTarget = readFileSync(target, "utf8"),
        beforeSource = readFileSync(source, "utf8");
      assert.equal(planSubtree(source, "archive").kind, "ok");
      const mutation = beginMutation();
      assert.throws(
        () => archiveSessionFile(source, { mutation }),
        /Continuation could not be completed/,
      );
      const log = mutation.endMutation();
      assert.deepEqual(log.conflicts, [source]);
      assert.equal(readFileSync(target, "utf8"), beforeTarget);
      assert.equal(readFileSync(source, "utf8"), beforeSource);
    } finally {
      cleanup(dir, old);
    }
  }
});

test("fully replayed continuation is planned then merged once", async () => {
  const { readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "replay-tail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(target, "id");
    mkdirSync(dirname(source), { recursive: true });
    const m1 = '{"type":"message","id":"m1","parentId":null}',
      m2 = JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        padding: "x".repeat(4 * 1024 * 1024 + 1),
      });
    writeFileSync(target, `${readFileSync(target, "utf8")}${m1}\n${m2}\n`);
    writeFileSync(source, `${m2}\n`);
    assert.equal(planSubtree(source, "archive").kind, "ok");
    assert.deepEqual(archiveSessionFile(source), [target]);
    assert.equal(existsSync(source), false);
    assert.equal(readFileSync(target, "utf8").split('"id":"m2"').length - 1, 1);
  } finally {
    cleanup(dir, old);
  }
});

test("injected disk plan takes precedence over stale loaded descendants and loading blocks actions", async () => {
  const { PickerState } = await import("../../src/picker-state.ts");
  const { dir, parent, child, old } = rootFixture();
  try {
    const record = (path: string, id: string, parentSessionPath?: string) => ({
      info: {
        path,
        id,
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
        parentSessionPath,
      },
      archived: false,
      archiveDate: new Date(),
    });
    const remote = join(dir, "sessions", "elsewhere", "remote.jsonl"),
      records = [record(parent, "parent"), record(remote, "remote", parent)];
    seed(remote, "remote", parent);
    const state = new PickerState(records, remote, "/project", (row, kind) =>
      planSubtree(row.info.path, kind, [remote], remote),
    );
    state.move(0);
    assert.equal(state.deleteAction(), "delete");
    state.beginLoading();
    state.setRecords([record(parent, "parent")]);
    assert.equal(state.deleteAction(), "none");
    assert.equal(state.archiveAction(), "none");
    assert.ok(existsSync(child));
  } finally {
    cleanup(dir, old);
  }
});

test("a .jsonl-named companion directory is not counted as another session", async () => {
  const { deleteSession } = await import("../../src/commands.ts");
  const dir = mkdtempSync(join(tmpdir(), "companion-classification-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl.jsonl"),
      companion = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "id");
    mkdirSync(companion);
    const plan = planSubtree(file, "delete");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.equal(plan.sessions, 1);
    assert.deepEqual(plan.paths, [file]);
    const notices: string[] = [];
    const ctx = {
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: { notify: (m: string) => notices.push(m) },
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
    const result = deleteSession(ctx, record);
    assert.equal(result.deleted.length, 2);
    assert.ok(notices.includes("Deleted 1 session"));
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(companion), false);
  } finally {
    cleanup(dir, old);
  }
});

test("a same-name regular session is not mistaken for a companion", () => {
  const dir = mkdtempSync(join(tmpdir(), "companion-regular-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl.jsonl"),
      other = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "one");
    seed(other, "two");
    assert.equal(planSubtree(file, "delete").kind, "ok");
    deleteSessionFile(file, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(other), true);
  } finally {
    cleanup(dir, old);
  }
});

test("production delete log invalidates both physical and alias catalog keys", async () => {
  const { symlinkSync } = await import("node:fs"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { beginMutation } = await import("../../src/fork/mutation-log.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "delete-alias-catalog-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions"),
      physical = join(live, cwdDirName("/one"), "x.jsonl"),
      alias = join(live, cwdDirName("/two"));
    seed(physical, "id");
    symlinkSync(dirname(physical), alias);
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("current", "/one", { sources: ["live"] })).length,
      1,
    );
    assert.equal(
      (await catalog.load("current", "/two", { sources: ["live"] })).length,
      1,
    );
    const mutation = beginMutation();
    const result = deleteSessionFile(join(alias, "x.jsonl"), {
      mutation,
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(result.refused, false);
    invalidateCatalog(catalog, mutation.endMutation(), [physical]);
    assert.equal(
      (await catalog.load("current", "/one", { sources: ["live"] })).length,
      0,
    );
    assert.equal(
      (await catalog.load("current", "/two", { sources: ["live"] })).length,
      0,
    );
  } finally {
    cleanup(dir, old);
  }
});

test("a torn continuation remains a bounded-plan candidate", () => {
  const dir = mkdtempSync(join(tmpdir(), "planned-torn-tail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(target, "id");
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, '{"type":"message","id":"m2"');
    const plan = planSubtree(source, "archive");
    assert.equal(plan.kind, "ok");
  } finally {
    cleanup(dir, old);
  }
});

test("oversized unknown headers never establish a destructive or resume twin", async () => {
  const { resolveResumeTarget } = await import("../../src/commands.ts");
  const dir = mkdtempSync(join(tmpdir(), "long-header-twins-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "A", "x.jsonl");
    for (const [file, id] of [
      [live, "L"],
      [archived, "A"],
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", padding: "x".repeat(6000) })}\n`,
      );
    }
    const plan = planSubtree(live, "delete");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(plan.paths, [live]);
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
    deleteSessionFile(live, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(existsSync(archived), true);
  } finally {
    cleanup(dir, old);
  }
});

test("archive and restore preflight refuse a symlinked child destination without moving root", async () => {
  const { symlinkSync, readFileSync, readlinkSync, lstatSync } = await import(
    "node:fs"
  );
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  for (const operation of ["archive", "restore"] as const)
    for (const dangling of [false, true]) {
      const { dir, parent, child, old } = rootFixture();
      try {
        let root = parent,
          descendant = child;
        if (operation === "restore") {
          const moved = archiveSessionFile(parent);
          root = moved.find((p) => p.endsWith("/parent.jsonl"))!;
          descendant = moved.find((p) => p.endsWith("/child.jsonl"))!;
        }
        const destination =
          operation === "archive"
            ? join(dir, "sessions-archive", "A", "child.jsonl")
            : child;
        const outside = join(dir, "outside.jsonl");
        if (!dangling) writeFileSync(outside, "untouched");
        mkdirSync(dirname(destination), { recursive: true });
        symlinkSync(outside, destination);
        const metadata =
          operation === "archive"
            ? `${destination.slice(0, -6)}.meta.json`
            : sidecarPath(descendant);
        if (operation === "archive")
          writeFileSync(metadata, "existing metadata");
        const metadataBytes = readFileSync(metadata),
          linkBefore = lstatSync(destination);
        const rootBytes = readFileSync(root, "utf8"),
          childBytes = readFileSync(descendant, "utf8");
        assert.deepEqual(planSubtree(root, operation), {
          kind: "refused",
          reason: "invalid-destination",
        });
        const mutation = beginMutation();
        assert.deepEqual(
          operation === "archive"
            ? archiveSessionFile(root, { mutation })
            : restoreSessionFile(root, { mutation }),
          [],
        );
        assert.equal(mutation.endMutation().refusal, "invalid-destination");
        assert.equal(readFileSync(root, "utf8"), rootBytes);
        assert.equal(readFileSync(descendant, "utf8"), childBytes);
        assert.equal(lstatSync(destination).ino, linkBefore.ino);
        assert.equal(readlinkSync(destination), outside);
        assert.deepEqual(readFileSync(metadata), metadataBytes);
        if (dangling) assert.equal(existsSync(outside), false);
        else assert.equal(readFileSync(outside, "utf8"), "untouched");
      } finally {
        cleanup(dir, old);
      }
    }
});

test("occupied restore root takes precedence over unsafe descendant in plan and execution", async () => {
  const { symlinkSync } = await import("node:fs"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const { dir, parent, child, old } = rootFixture();
  try {
    const moved = archiveSessionFile(parent),
      archived = moved.find((p) => p.endsWith("/parent.jsonl"))!;
    seed(parent, "occupied");
    const outside = join(dir, "outside");
    writeFileSync(outside, "safe");
    symlinkSync(outside, child);
    assert.deepEqual(planSubtree(archived, "restore"), {
      kind: "refused",
      reason: "live-exists",
    });
    const mutation = beginMutation();
    assert.deepEqual(restoreSessionFile(archived, { mutation }), []);
    assert.equal(mutation.endMutation().refusal, "live-exists");
    assert.ok(existsSync(archived));
    assert.ok(existsSync(parent));
  } finally {
    cleanup(dir, old);
  }
});

test("metadata-only host refuses destructive plans and operations on a cached archive subtree", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { setHostCapabilities } = await import(
      "../../src/fork/host-capabilities.ts"
    ),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const { dir, parent, old } = rootFixture();
  try {
    const moved = archiveSessionFile(parent),
      root = moved.find((p) => p.endsWith("/parent.jsonl"))!,
      archivedChild = moved.find((p) => p.endsWith("/child.jsonl"))!;
    const catalog = new SessionCatalog();
    const warm = await catalog.load("all", "/project", {
      sources: ["archive"],
    });
    assert.equal(warm.length, 2);
    const activeRoot = join(dir, "sessions", "other", "live.jsonl");
    seed(activeRoot, "live");
    const restoreHost = setHostCapabilities({
      jsonl: false,
      metadata: true,
      directory: true,
    });
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      assert.equal(
        (await catalog.load("all", "/project", { sources: ["archive"] }))
          .length,
        2,
      );
      for (const kind of ["restore", "delete"] as const) {
        assert.deepEqual(planSubtree(root, kind), {
          kind: "refused",
          reason: "invalid-destination",
        });
        const mutation = beginMutation();
        if (kind === "restore")
          assert.deepEqual(restoreSessionFile(root, { mutation }), []);
        else assert.equal(deleteSessionFile(root, { mutation }).refused, true);
        const result = mutation.endMutation();
        assert.equal(result.refusal, "invalid-destination");
        assert.equal(result.performed, false);
      }
      assert.deepEqual(planSubtree(activeRoot, "archive"), {
        kind: "refused",
        reason: "invalid-destination",
      });
      const archiveMutation = beginMutation();
      assert.deepEqual(
        archiveSessionFile(activeRoot, { mutation: archiveMutation }),
        [],
      );
      assert.equal(
        archiveMutation.endMutation().refusal,
        "invalid-destination",
      );
      assert.ok(existsSync(activeRoot));
      assert.ok(existsSync(root));
      assert.ok(existsSync(archivedChild));
      assert.equal(
        events.filter(
          (e) =>
            e.kind === "scan" ||
            e.kind === "readStart" ||
            e.kind === "firstEntry",
        ).length,
        0,
      );
    } finally {
      stop();
      restoreHost();
    }
  } finally {
    cleanup(dir, old);
  }
});

test("every hard-linked protected descendant branch stays out of the plan and operation", async () => {
  const { linkSync } = await import("node:fs");
  const { dir, parent, child, old } = rootFixture();
  try {
    const protectedPath = join(dir, "sessions", "B", "current.jsonl"),
      sibling = join(dirname(parent), "sibling.jsonl");
    rmSync(child);
    seed(protectedPath, "protected", parent);
    linkSync(protectedPath, child);
    linkSync(protectedPath, sibling);
    const plan = planSubtree(parent, "archive", [protectedPath]);
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(plan.paths, [parent]);
    const moved = archiveSessionFile(parent, { protect: [protectedPath] });
    assert.equal(moved.length, 1);
    assert.ok(existsSync(child));
    assert.ok(existsSync(sibling));
    assert.ok(existsSync(protectedPath));
  } finally {
    cleanup(dir, old);
  }
});

test("nested hard-linked companion protection refuses archive restore and delete", async () => {
  const { linkSync } = await import("node:fs"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  for (const kind of ["archive", "restore", "delete"] as const) {
    const { dir, parent, child, old } = rootFixture();
    try {
      rmSync(child);
      let root = parent;
      if (kind === "restore") root = archiveSessionFile(parent)[0]!;
      const protectedPath = join(
        dir,
        "sessions",
        "elsewhere",
        "protected.jsonl",
      );
      seed(protectedPath, "protected");
      const nested = join(dirname(root), "parent", "nested", "linked.jsonl");
      mkdirSync(dirname(nested), { recursive: true });
      linkSync(protectedPath, nested);
      assert.deepEqual(planSubtree(root, kind, [protectedPath]), {
        kind: "refused",
        reason: "protected",
      });
      const mutation = beginMutation();
      if (kind === "archive")
        assert.deepEqual(
          archiveSessionFile(root, { protect: [protectedPath], mutation }),
          [],
        );
      else if (kind === "restore")
        assert.deepEqual(
          restoreSessionFile(root, { protect: [protectedPath], mutation }),
          [],
        );
      else
        assert.equal(
          deleteSessionFile(root, { protect: [protectedPath], mutation })
            .refused,
          true,
        );
      const result = mutation.endMutation();
      assert.equal(result.refusal, "protected");
      assert.equal(result.performed, false);
      assert.ok(existsSync(root));
      assert.ok(existsSync(nested));
      assert.ok(existsSync(protectedPath));
    } finally {
      cleanup(dir, old);
    }
  }
});

test("restore excludes protected missing destination through a live directory alias", async () => {
  const { symlinkSync } = await import("node:fs");
  const { dir, parent, child, old } = rootFixture();
  try {
    const moved = archiveSessionFile(parent),
      archivedParent = moved.find((p) => p.endsWith("/parent.jsonl"))!,
      archivedChild = moved.find((p) => p.endsWith("/child.jsonl"))!;
    const real = join(dir, "sessions", "A"),
      alias = join(dir, "sessions", "alias");
    symlinkSync(real, alias);
    const missingProtected = join(alias, "child.jsonl");
    const plan = planSubtree(archivedParent, "restore", [missingProtected]);
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(plan.paths, [archivedParent]);
    assert.deepEqual(
      restoreSessionFile(archivedParent, { protect: [missingProtected] }),
      [parent],
    );
    assert.ok(existsSync(archivedChild));
    assert.equal(existsSync(child), false);
  } finally {
    cleanup(dir, old);
  }
});

test("archive refuses an occupied protected destination even with a different raw ID", async () => {
  const { readFileSync } = await import("node:fs"),
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const { dir, parent, child, old } = rootFixture();
  try {
    rmSync(child);
    const target = join(dir, "sessions-archive", "A", "parent.jsonl");
    seed(target, "different");
    assert.equal(rebuildSidecarSync(target).status, "written");
    const sourceBytes = readFileSync(parent, "utf8"),
      targetBytes = readFileSync(target, "utf8"),
      side = sidecarPath(target),
      sideBytes = readFileSync(side, "utf8");
    assert.deepEqual(planSubtree(parent, "archive", [target]), {
      kind: "refused",
      reason: "protected",
    });
    const mutation = beginMutation();
    assert.deepEqual(
      archiveSessionFile(parent, { protect: [target], mutation }),
      [],
    );
    assert.equal(mutation.endMutation().refusal, "protected");
    assert.equal(readFileSync(parent, "utf8"), sourceBytes);
    assert.equal(readFileSync(target, "utf8"), targetBytes);
    assert.equal(readFileSync(side, "utf8"), sideBytes);
  } finally {
    cleanup(dir, old);
  }
});

test("delete plan and primitive prioritize protected child over unsafe companions", async () => {
  const { symlinkSync } = await import("node:fs"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const { dir, parent, child, old } = rootFixture();
  try {
    const outside = join(dir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(dirname(parent), "subagent-artifacts"));
    assert.deepEqual(planSubtree(parent, "delete", [child]), {
      kind: "refused",
      reason: "protected",
    });
    const mutation = beginMutation();
    assert.equal(
      deleteSessionFile(parent, { protect: [child], mutation }).refused,
      true,
    );
    assert.equal(mutation.endMutation().refusal, "protected");
    assert.ok(existsSync(parent));
    assert.ok(existsSync(child));
  } finally {
    cleanup(dir, old);
  }
});

test("self-parent and cycles count each session pathname once for archive and restore", () => {
  for (const cyclic of [false, true]) {
    const { dir, parent, child, old } = rootFixture();
    try {
      seed(parent, "parent", cyclic ? child : parent);
      const plan = planSubtree(parent, "archive");
      assert.equal(plan.kind, "ok");
      if (plan.kind !== "ok") return;
      assert.equal(plan.sessions, 2);
      assert.equal(new Set(plan.paths).size, 2);
      const moved = archiveSessionFile(parent);
      assert.equal(moved.length, 2);
      assert.equal(new Set(moved).size, 2);
      const root = moved.find((p) => p.endsWith("/parent.jsonl"))!,
        restorePlan = planSubtree(root, "restore");
      assert.equal(restorePlan.kind, "ok");
      if (restorePlan.kind !== "ok") return;
      assert.equal(restorePlan.sessions, 2);
      assert.equal(restoreSessionFile(root).length, 2);
    } finally {
      cleanup(dir, old);
    }
  }
});

test("restore skips an occupied child and its protected companion while restoring parent", async () => {
  const { linkSync, readFileSync } = await import("node:fs"),
    { dir, parent, child, old } = rootFixture();
  try {
    const moved = archiveSessionFile(parent),
      archivedParent = moved.find((p) => p.endsWith("/parent.jsonl"))!,
      archivedChild = moved.find((p) => p.endsWith("/child.jsonl"))!;
    seed(child, "occupant");
    const occupant = readFileSync(child, "utf8"),
      protectedFile = join(dir, "sessions", "B", "protected.jsonl");
    seed(protectedFile, "protected");
    const companion = join(
      dirname(archivedChild),
      "child",
      "nested",
      "protected.jsonl",
    );
    mkdirSync(dirname(companion), { recursive: true });
    linkSync(protectedFile, companion);
    const childBefore = readFileSync(archivedChild),
      companionBefore = readFileSync(companion);
    const plan = planSubtree(archivedParent, "restore", [protectedFile]);
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(plan.paths, [archivedParent]);
    assert.deepEqual(
      restoreSessionFile(archivedParent, { protect: [protectedFile] }),
      [parent],
    );
    assert.equal(readFileSync(child, "utf8"), occupant);
    assert.deepEqual(readFileSync(archivedChild), childBefore);
    assert.deepEqual(readFileSync(companion), companionBefore);
  } finally {
    cleanup(dir, old);
  }
});

test("restore never moves an occupied-preflight child when occupant disappears during parent move", async () => {
  const { linkSync, readFileSync, unlinkSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts");
  const { dir, parent, child, old } = rootFixture();
  try {
    const moved = archiveSessionFile(parent),
      archivedParent = moved.find((p) => p.endsWith("/parent.jsonl"))!,
      archivedChild = moved.find((p) => p.endsWith("/child.jsonl"))!;
    seed(child, "occupant");
    const protectedFile = join(dir, "sessions", "B", "protected.jsonl");
    seed(protectedFile, "protected");
    const companion = join(
      dirname(archivedChild),
      "child",
      "nested",
      "protected.jsonl",
    );
    mkdirSync(dirname(companion), { recursive: true });
    linkSync(protectedFile, companion);
    const childBefore = readFileSync(archivedChild),
      companionBefore = readFileSync(companion),
      side = sidecarPath(archivedChild),
      sideBefore = readFileSync(side);
    const plan = planSubtree(archivedParent, "restore", [protectedFile]);
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(plan.paths, [archivedParent]);
    const stop = setGuardProbe((e) => {
      if (e.kind === "before-move" && e.path === archivedParent)
        unlinkSync(child);
    });
    try {
      assert.deepEqual(
        restoreSessionFile(archivedParent, { protect: [protectedFile] }),
        [parent],
      );
    } finally {
      stop();
    }
    assert.equal(existsSync(child), false);
    assert.deepEqual(readFileSync(archivedChild), childBefore);
    assert.deepEqual(readFileSync(companion), companionBefore);
    assert.deepEqual(readFileSync(side), sideBefore);
  } finally {
    cleanup(dir, old);
  }
});

test("archive plan and executor prioritize protected FIFO destination without opening it", async () => {
  const { spawnSync } = await import("node:child_process"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const { dir, parent, child, old } = rootFixture();
  try {
    rmSync(child);
    const target = join(dir, "sessions-archive", "A", "parent.jsonl");
    mkdirSync(dirname(target), { recursive: true });
    assert.equal(spawnSync("mkfifo", [target]).status, 0);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      assert.deepEqual(planSubtree(parent, "archive", [target]), {
        kind: "refused",
        reason: "protected",
      });
      const mutation = beginMutation();
      assert.deepEqual(
        archiveSessionFile(parent, { protect: [target], mutation }),
        [],
      );
      const result = mutation.endMutation();
      assert.equal(result.refusal, "protected");
      assert.equal(result.performed, false);
      assert.ok(existsSync(parent));
      assert.ok(existsSync(target));
      assert.equal(
        events.filter(
          (e) =>
            e.path === target &&
            (e.kind === "header" || e.kind === "readStart"),
        ).length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    cleanup(dir, old);
  }
});

test("reserved transcript and superseded JSONLs never enter session plan or operation counts", () => {
  for (const kind of ["archive", "restore", "delete"] as const) {
    const { dir, parent, child, old } = rootFixture();
    try {
      rmSync(child);
      let root = parent;
      if (kind === "restore") root = archiveSessionFile(parent)[0]!;
      const transcript = join(dirname(root), "child_transcript.jsonl"),
        superseded = join(dirname(root), "child.superseded-copy.jsonl");
      seed(transcript, "t", root);
      seed(superseded, "s", root);
      const plan = planSubtree(root, kind);
      assert.equal(plan.kind, "ok");
      if (plan.kind !== "ok") return;
      assert.equal(plan.sessions, 1);
      assert.deepEqual(plan.paths, [root]);
      if (kind === "archive") assert.equal(archiveSessionFile(root).length, 1);
      else if (kind === "restore")
        assert.equal(restoreSessionFile(root).length, 1);
      else
        assert.equal(
          deleteSessionFile(root, {
            ops: {
              trash: () => false,
              remove: (path) => rmSync(path, { recursive: true, force: true }),
            },
          }).deleted.length,
          1,
        );
      assert.ok(existsSync(transcript));
      assert.ok(existsSync(superseded));
    } finally {
      cleanup(dir, old);
    }
  }
});

test("reserved session filenames are refused when selected directly", () => {
  for (const name of ["x_transcript.jsonl", "x.superseded-old.jsonl"])
    for (const kind of ["archive", "restore", "delete"] as const) {
      const { dir, old } = rootFixture();
      try {
        const file = join(
          dir,
          kind === "restore" ? "sessions-archive" : "sessions",
          "A",
          name,
        );
        seed(file, "id");
        const before = readFileSync(file);
        assert.deepEqual(planSubtree(file, kind), {
          kind: "refused",
          reason: "invalid-destination",
        });
        if (kind === "archive") assert.deepEqual(archiveSessionFile(file), []);
        else if (kind === "restore")
          assert.deepEqual(restoreSessionFile(file), []);
        else assert.equal(deleteSessionFile(file).refused, true);
        assert.deepEqual(readFileSync(file), before);
      } finally {
        cleanup(dir, old);
      }
    }
});

test("same-tree browser alias to an independent session is refused by plan and all mutations", () => {
  for (const kind of ["archive", "restore", "delete"] as const) {
    const { dir, old } = rootFixture();
    try {
      const tree = kind === "restore" ? "sessions-archive" : "sessions",
        root = join(dir, tree, "A", "victim.jsonl.jsonl"),
        victim = join(dir, tree, "B", "victim.jsonl");
      seed(root, "root");
      seed(victim, "victim");
      symlinkSync(
        join(dir, tree, "B"),
        join(dirname(root), ".pi-agent-browser-artifacts"),
      );
      const before = readFileSync(victim);
      assert.deepEqual(planSubtree(root, kind), {
        kind: "refused",
        reason: "invalid-destination",
      });
      if (kind === "archive") assert.deepEqual(archiveSessionFile(root), []);
      else if (kind === "restore")
        assert.deepEqual(restoreSessionFile(root), []);
      else assert.equal(deleteSessionFile(root).refused, true);
      assert.deepEqual(readFileSync(victim), before);
      assert.ok(existsSync(root));
    } finally {
      cleanup(dir, old);
    }
  }
});

test("browser alias cannot disguise a session behind a symlinked sessions root", () => {
  const { dir, old } = rootFixture();
  try {
    const logical = join(dir, "sessions"),
      physical = join(dir, "physical-sessions");
    rmSync(logical, { recursive: true, force: true });
    mkdirSync(physical);
    symlinkSync(physical, logical);
    const root = join(logical, "A", "victim.jsonl.jsonl"),
      victim = join(logical, "B", "victim.jsonl");
    seed(root, "root");
    seed(victim, "other");
    symlinkSync(
      dirname(victim),
      join(dirname(root), ".pi-agent-browser-artifacts"),
    );
    const before = readFileSync(victim);
    assert.deepEqual(planSubtree(root, "delete"), {
      kind: "refused",
      reason: "invalid-destination",
    });
    assert.equal(deleteSessionFile(root).refused, true);
    assert.ok(existsSync(root));
    assert.deepEqual(readFileSync(victim), before);
  } finally {
    cleanup(dir, old);
  }
});

test("real-path selection discovers alias-form parent pointers and preserves protected descendants", () => {
  const { dir, old } = rootFixture();
  try {
    const real = join(dir, "sessions", "real"),
      alias = join(dir, "sessions", "alias"),
      parent = join(real, "p.jsonl"),
      child = join(real, "c.jsonl"),
      grand = join(real, "g.jsonl");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, alias);
    seed(parent, "p");
    seed(child, "c", join(alias, "p.jsonl"));
    seed(grand, "g", join(alias, "c.jsonl"));
    const plan = planSubtree(parent, "archive");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(new Set(plan.paths), new Set([parent, child, grand]));
    const protectedPlan = planSubtree(parent, "archive", [child]);
    assert.equal(protectedPlan.kind, "ok");
    if (protectedPlan.kind !== "ok") return;
    assert.deepEqual(protectedPlan.paths, [parent]);
    assert.deepEqual(archiveSessionFile(parent, { protect: [child] }), [
      join(dir, "sessions-archive", "real", "p.jsonl"),
    ]);
    assert.equal(existsSync(child), true);
    assert.equal(existsSync(grand), true);
  } finally {
    cleanup(dir, old);
  }
});

test("archived parent discovers children whose live parent alias is now missing", () => {
  for (const operation of ["restore", "delete"] as const) {
    const { dir, old } = rootFixture();
    try {
      const real = join(dir, "sessions", "real"),
        alias = join(dir, "sessions", "alias"),
        parent = join(real, "p.jsonl"),
        a = join(real, "a.jsonl"),
        b = join(real, "b.jsonl");
      mkdirSync(real, { recursive: true });
      symlinkSync(real, alias);
      seed(parent, "p");
      seed(a, "a", join(alias, "p.jsonl"));
      seed(b, "b", join(alias, "a.jsonl"));
      const archived = archiveSessionFile(parent),
        root = archived.find((p) => p.endsWith("p.jsonl"))!;
      assert.equal(archived.length, 3);
      const plan = planSubtree(root, operation);
      assert.equal(plan.kind, "ok");
      if (plan.kind !== "ok") return;
      assert.deepEqual(new Set(plan.paths), new Set(archived));
      if (operation === "restore")
        assert.equal(restoreSessionFile(root).length, 3);
      else
        assert.equal(
          deleteSessionFile(root, {
            ops: {
              trash: () => false,
              remove: (p) => rmSync(p, { recursive: true, force: true }),
            },
          }).deleted.length,
          3,
        );
    } finally {
      cleanup(dir, old);
    }
  }
});

test("alias parent does not link an unrelated occupied live twin", () => {
  const { dir, old } = rootFixture();
  try {
    const real = join(dir, "sessions", "real"),
      alias = join(dir, "sessions", "alias"),
      parent = join(real, "p.jsonl"),
      child = join(real, "c.jsonl");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, alias);
    seed(parent, "p");
    seed(child, "c", join(alias, "p.jsonl"));
    const archived = archiveSessionFile(parent),
      root = archived.find((p) => p.endsWith("p.jsonl"))!;
    seed(parent, "different");
    const plan = planSubtree(root, "delete");
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.ok(!plan.paths.includes(parent));
  } finally {
    cleanup(dir, old);
  }
});

test("nested companion link to protected file refuses archive restore and delete", () => {
  for (const operation of ["archive", "restore", "delete"] as const)
    for (const protectedLink of [false, true]) {
      const { dir, old } = rootFixture();
      try {
        const tree = operation === "restore" ? "sessions-archive" : "sessions",
          base = join(dir, tree, "protected"),
          file = join(base, "x.jsonl"),
          target = join(base, "protected.bin"),
          nested = join(base, "x", "nested"),
          link = join(nested, "pointer");
        seed(file, "id");
        writeFileSync(target, "protected");
        mkdirSync(nested, { recursive: true });
        symlinkSync(target, link);
        const protect = [protectedLink ? link : target],
          before = readFileSync(file),
          marker = readFileSync(target);
        assert.deepEqual(planSubtree(file, operation, protect), {
          kind: "refused",
          reason: "protected",
        });
        if (operation === "archive")
          assert.deepEqual(archiveSessionFile(file, { protect }), []);
        else if (operation === "restore")
          assert.deepEqual(restoreSessionFile(file, { protect }), []);
        else assert.equal(deleteSessionFile(file, { protect }).refused, true);
        assert.deepEqual(readFileSync(file), before);
        assert.deepEqual(readFileSync(target), marker);
        assert.equal(existsSync(link), true);
      } finally {
        cleanup(dir, old);
      }
    }
});

test("protected missing physical destination excludes aliased child branch before companion preflight", () => {
  const { dir, parent, child, old } = rootFixture();
  try {
    const alias = join(dir, "sessions", "alias"),
      selected = join(alias, "parent.jsonl"),
      grand = join(dirname(child), "grand.jsonl"),
      protectedDestination = join(dir, "sessions-archive", "A", "child.jsonl"),
      companion = join(dirname(child), "child", "nested", "artifact.txt");
    symlinkSync(dirname(parent), alias);
    seed(grand, "grand", child);
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "artifact");
    const childBefore = readFileSync(child),
      grandBefore = readFileSync(grand),
      companionBefore = readFileSync(companion);
    const plan = planSubtree(selected, "archive", [protectedDestination]);
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(plan.paths, [realpathSync(parent)]);
    const moved = archiveSessionFile(selected, {
      protect: [protectedDestination],
    });
    assert.deepEqual(moved, [
      join(dir, "sessions-archive", "A", "parent.jsonl"),
    ]);
    assert.deepEqual(readFileSync(child), childBefore);
    assert.deepEqual(readFileSync(grand), grandBefore);
    assert.deepEqual(readFileSync(companion), companionBefore);
    assert.equal(existsSync(protectedDestination), false);
  } finally {
    cleanup(dir, old);
  }
});

test("malformed unrelated pending entries do not break planned archive or delete", async () => {
  const { statePath, readPending } = await import("../../src/state.ts");
  for (const operation of ["archive", "delete"] as const) {
    const { dir, parent, child, old } = rootFixture();
    try {
      rmSync(child);
      const other = join(dir, "sessions", "other", "unrelated.jsonl");
      seed(other, "unrelated");
      writeFileSync(
        statePath(),
        JSON.stringify({
          pendingArchive: {
            bad: {},
            empty: { path: "" },
            wrong: { path: 7 },
            keep: { path: other, cwd: "/project", requestedAt: "2025-01-01" },
          },
        }),
      );
      const plan = planSubtree(parent, operation);
      assert.equal(plan.kind, "ok");
      if (plan.kind !== "ok") return;
      assert.deepEqual(plan.paths, [realpathSync(parent)]);
      if (operation === "archive")
        assert.deepEqual(archiveSessionFile(parent), [
          join(dir, "sessions-archive", "A", "parent.jsonl"),
        ]);
      else {
        const result = deleteSessionFile(parent, {
          ops: {
            trash: () => false,
            remove: (p) => rmSync(p, { recursive: true, force: true }),
          },
        });
        assert.deepEqual(result.deleted, [parent]);
      }
      assert.equal(readPending().keep?.path, other);
      assert.ok(readPending().bad);
      assert.ok(existsSync(other));
    } finally {
      cleanup(dir, old);
    }
  }
});

test("shared artifact containers are not claimed by ambiguous session filenames", () => {
  for (const operation of ["archive", "restore", "delete"] as const)
    for (const name of ["subagent-artifacts.jsonl", "x_.jsonl"]) {
      const { dir, parent, child, old } = rootFixture();
      try {
        rmSync(parent);
        rmSync(child);
        const tree = operation === "restore" ? "sessions-archive" : "sessions",
          base = join(dir, tree, "A"),
          source = join(base, name),
          artifacts = join(base, "subagent-artifacts"),
          browser = join(base, ".pi-agent-browser-artifacts", "other"),
          run = join(artifacts, "other_output.md"),
          meta = join(artifacts, "other_meta.json"),
          marker = join(browser, "marker");
        seed(source, "id");
        mkdirSync(artifacts, { recursive: true });
        mkdirSync(browser, { recursive: true });
        writeFileSync(run, "other run");
        writeFileSync(meta, JSON.stringify({ parentSessionId: "other" }));
        writeFileSync(marker, "other browser");
        const before = [
            readFileSync(run),
            readFileSync(meta),
            readFileSync(marker),
          ],
          plan = planSubtree(source, operation);
        assert.equal(plan.kind, "ok");
        if (operation === "archive")
          assert.equal(archiveSessionFile(source).length, 1);
        else if (operation === "restore")
          assert.equal(restoreSessionFile(source).length, 1);
        else
          assert.equal(
            deleteSessionFile(source, {
              ops: {
                trash: () => false,
                remove: (p) => rmSync(p, { recursive: true, force: true }),
              },
            }).deleted.length,
            1,
          );
        assert.deepEqual(
          [readFileSync(run), readFileSync(meta), readFileSync(marker)],
          before,
        );
      } finally {
        cleanup(dir, old);
      }
    }
});

test("browser alias cannot claim shared subagent artifacts for any operation", () => {
  for (const operation of ["archive", "restore", "delete"] as const) {
    const { dir, parent, child, old } = rootFixture();
    try {
      rmSync(parent);
      rmSync(child);
      const tree = operation === "restore" ? "sessions-archive" : "sessions",
        base = join(dir, tree, "A"),
        source = join(base, "subagent-artifacts.jsonl"),
        container = join(base, "subagent-artifacts"),
        run = join(container, "other_output.md"),
        meta = join(container, "other_meta.json");
      seed(source, "id");
      mkdirSync(container, { recursive: true });
      writeFileSync(run, "unrelated run");
      writeFileSync(meta, JSON.stringify({ parentSessionId: "other" }));
      symlinkSync(".", join(base, ".pi-agent-browser-artifacts"));
      const before = [
        readFileSync(source),
        readFileSync(run),
        readFileSync(meta),
      ];
      assert.deepEqual(planSubtree(source, operation), {
        kind: "refused",
        reason: "invalid-destination",
      });
      if (operation === "archive")
        assert.deepEqual(archiveSessionFile(source), []);
      else if (operation === "restore")
        assert.deepEqual(restoreSessionFile(source), []);
      else
        assert.equal(
          deleteSessionFile(source, {
            ops: {
              trash: () => false,
              remove: (p) => rmSync(p, { recursive: true, force: true }),
            },
          }).refused,
          true,
        );
      assert.deepEqual(
        [readFileSync(source), readFileSync(run), readFileSync(meta)],
        before,
      );
    } finally {
      cleanup(dir, old);
    }
  }
});

test("browser alias cannot move or delete the legacy archive index", () => {
  for (const operation of ["restore", "delete"] as const) {
    const { dir, parent, child, old } = rootFixture();
    try {
      rmSync(parent);
      rmSync(child);
      const root = join(dir, "sessions-archive"),
        base = join(root, "A"),
        source = join(base, "index.json.jsonl"),
        index = join(root, "index.json");
      seed(source, "id");
      writeFileSync(index, '{"legacy":"unchanged"}');
      symlinkSync("..", join(base, ".pi-agent-browser-artifacts"));
      const before = readFileSync(index);
      assert.deepEqual(planSubtree(source, operation), {
        kind: "refused",
        reason: "invalid-destination",
      });
      if (operation === "restore")
        assert.deepEqual(restoreSessionFile(source), []);
      else
        assert.equal(
          deleteSessionFile(source, {
            ops: {
              trash: () => false,
              remove: (p) => rmSync(p, { recursive: true, force: true }),
            },
          }).refused,
          true,
        );
      assert.equal(existsSync(source), true);
      assert.deepEqual(readFileSync(index), before);
    } finally {
      cleanup(dir, old);
    }
  }
});

test("browser container redirected to another slug cannot claim shared runs", () => {
  for (const operation of ["archive", "restore", "delete"] as const) {
    const { dir, parent, child, old } = rootFixture();
    try {
      rmSync(parent);
      rmSync(child);
      const tree = operation === "restore" ? "sessions-archive" : "sessions",
        a = join(dir, tree, "A"),
        b = join(dir, tree, "B"),
        source = join(a, "subagent-artifacts.jsonl"),
        shared = join(b, "subagent-artifacts"),
        meta = join(shared, "other_meta.json"),
        output = join(shared, "other_output.md");
      seed(source, "id");
      mkdirSync(shared, { recursive: true });
      writeFileSync(meta, JSON.stringify({ parentSessionId: "other" }));
      writeFileSync(output, "other data");
      symlinkSync("../B", join(a, ".pi-agent-browser-artifacts"));
      const before = [
        readFileSync(source),
        readFileSync(meta),
        readFileSync(output),
      ];
      assert.deepEqual(planSubtree(source, operation), {
        kind: "refused",
        reason: "invalid-destination",
      });
      if (operation === "archive")
        assert.deepEqual(archiveSessionFile(source), []);
      else if (operation === "restore")
        assert.deepEqual(restoreSessionFile(source), []);
      else
        assert.equal(
          deleteSessionFile(source, {
            ops: {
              trash: () => false,
              remove: (p) => rmSync(p, { recursive: true, force: true }),
            },
          }).refused,
          true,
        );
      assert.deepEqual(
        [readFileSync(source), readFileSync(meta), readFileSync(output)],
        before,
      );
    } finally {
      cleanup(dir, old);
    }
  }
});

test("archive refuses browser destination alias that would create the legacy index", () => {
  const { dir, parent, child, old } = rootFixture();
  try {
    rmSync(parent);
    rmSync(child);
    const live = join(dir, "sessions", "A"),
      source = join(live, "index.json.jsonl"),
      browser = join(live, ".pi-agent-browser-artifacts", "index.json"),
      targetSlug = join(dir, "sessions-archive", "A"),
      index = join(dir, "sessions-archive", "index.json");
    seed(source, "id");
    mkdirSync(dirname(browser), { recursive: true });
    writeFileSync(browser, "companion");
    mkdirSync(targetSlug, { recursive: true });
    symlinkSync("..", join(targetSlug, ".pi-agent-browser-artifacts"));
    const before = [readFileSync(source), readFileSync(browser)];
    assert.deepEqual(planSubtree(source, "archive"), {
      kind: "refused",
      reason: "invalid-destination",
    });
    assert.deepEqual(archiveSessionFile(source), []);
    assert.equal(existsSync(index), false);
    assert.deepEqual([readFileSync(source), readFileSync(browser)], before);
  } finally {
    cleanup(dir, old);
  }
});

test("browser alias cannot claim another archive sidecar on restore or delete", async () => {
  const { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { clearLiteCache } = await import("../../src/fork/lite-session-info.ts");
  for (const operation of ["restore", "delete"] as const) {
    const { dir, parent, child, old } = rootFixture();
    try {
      rmSync(parent);
      rmSync(child);
      const base = join(dir, "sessions-archive", "A"),
        other = join(base, "other.jsonl"),
        source = join(base, "other.meta.json.jsonl");
      seed(other, "other");
      seed(source, "source");
      assert.equal(
        rebuildSidecarSync(other, { archivedAt: "2030-01-01T00:00:00.000Z" })
          .status,
        "written",
      );
      const meta = sidecarPath(other),
        before = [
          readFileSync(other),
          readFileSync(meta),
          readFileSync(source),
        ];
      symlinkSync(".", join(base, ".pi-agent-browser-artifacts"));
      assert.deepEqual(planSubtree(source, operation), {
        kind: "refused",
        reason: "invalid-destination",
      });
      if (operation === "restore")
        assert.deepEqual(restoreSessionFile(source), []);
      else
        assert.equal(
          deleteSessionFile(source, {
            ops: {
              trash: () => false,
              remove: (p) => rmSync(p, { recursive: true, force: true }),
            },
          }).refused,
          true,
        );
      assert.deepEqual(
        [readFileSync(other), readFileSync(meta), readFileSync(source)],
        before,
      );
      clearLiteCache();
      const events: ProbeEvent[] = [],
        stop = setReadProbe((e) => events.push(e));
      let rows;
      try {
        rows = await new SessionCatalog().load("all", "/project", {
          sources: ["archive"],
        });
      } finally {
        stop();
      }
      assert.equal(
        rows.find((r) => r.rawId === "other")?.archiveDate.toISOString(),
        "2030-01-01T00:00:00.000Z",
      );
      assert.equal(
        events.filter((e) => e.kind === "scan" && e.path === other).length,
        0,
      );
    } finally {
      clearLiteCache();
      cleanup(dir, old);
    }
  }
});
