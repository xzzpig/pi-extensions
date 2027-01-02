import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  archiveSessionFile,
  descendantFiles,
  movableFiles,
  protectedKeys,
  restoreSessionFile,
} from "../../src/archive.ts";
import { deleteSessionFile } from "../../src/delete.ts";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { PickerState } from "../../src/picker-state.ts";
import { planSubtree } from "../../src/fork/subtree-plan.ts";
import { descendantRecords, parentPaths } from "../../src/sessions.ts";
import { capturedPaths } from "../../src/commands.ts";
import { resolveRelativeParent } from "../../src/fork/relative-parent.ts";
import { archiveRoot, cwdDirName, sessionsRoot } from "../../src/paths.ts";

function sessionText(
  id: string,
  entryId: string,
  parentSession?: string,
): string {
  return `${JSON.stringify({
    type: "session",
    version: 3,
    id,
    cwd: "/project",
    timestamp: "2025-01-01T00:00:00.000Z",
    ...(parentSession === undefined ? {} : { parentSession }),
  })}\n${JSON.stringify({
    type: "message",
    id: entryId,
    timestamp: "2025-01-01T00:00:01.000Z",
    message: { role: "user", content: id },
  })}\n`;
}

function seed(
  file: string,
  id: string,
  entryId: string,
  parentSession?: string,
): Buffer {
  mkdirSync(dirname(file), { recursive: true });
  const bytes = Buffer.from(sessionText(id, entryId, parentSession));
  writeFileSync(file, bytes);
  return bytes;
}

async function withAgent(
  fn: (paths: {
    dir: string;
    currentAgent: string;
    externalAgent: string;
    slug: string;
  }) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "relative-parent-"));
  const saved = {
    agent: process.env.PI_CODING_AGENT_DIR,
    archive: process.env.PI_SESSIONS_ARCHIVE_DIR,
  };
  const currentAgent = join(dir, "agent-b");
  const externalAgent = join(dir, "agent-a");
  mkdirSync(join(currentAgent, "sessions"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = currentAgent;
  delete process.env.PI_SESSIONS_ARCHIVE_DIR;
  try {
    await fn({
      dir,
      currentAgent,
      externalAgent,
      slug: cwdDirName("/project"),
    });
  } finally {
    if (saved.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved.agent;
    if (saved.archive === undefined)
      delete process.env.PI_SESSIONS_ARCHIVE_DIR;
    else process.env.PI_SESSIONS_ARCHIVE_DIR = saved.archive;
    rmSync(dir, { recursive: true, force: true });
  }
}

function deleteOptions(protect: readonly string[] = []) {
  return {
    protect,
    ops: {
      trash: () => false,
      remove: (path: string) => rmSync(path, { recursive: true, force: true }),
    },
  };
}

test("remote path spellings never collapse a different-id local cwd alias", () =>
  withAgent(async ({ dir, slug }) => {
    const originalCwd = process.cwd();
    process.chdir(dir);
    try {
      const remoteSpelling = `nas:pi-sessions/${slug}/a_parent.jsonl`;
      const localAlias = join(dir, remoteSpelling);
      mkdirSync(dirname(localAlias), { recursive: true });
      writeFileSync(localAlias, "local alias is not the remote session\n");
      const key = `${slug}/a_parent.jsonl`;
      const resolution = resolveRelativeParent(`/foreign/sessions/${key}`, {
        includeLocalRoots: false,
        candidates: [
          {
            path: remoteSpelling,
            remote: true,
            key,
            id: "remote-id",
            idKnown: true,
          },
          {
            path: remoteSpelling,
            remote: false,
            key,
            id: "live-id",
            idKnown: true,
          },
        ],
      });
      assert.equal(resolution.status, "ambiguous");
      assert.deepEqual(
        capturedPaths({
          info: { path: remoteSpelling },
          observation: {},
        } as never),
        [],
      );
    } finally {
      process.chdir(originalCwd);
    }
  }));

test("different agent roots match by unique relative parent key without rewriting JSONL", () =>
  withAgent(async ({ externalAgent, slug }) => {
    const parent = join(sessionsRoot(), slug, "a_parent.jsonl");
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    const grandchild = join(sessionsRoot(), slug, "c_grand.jsonl");
    const externalParent = join(
      externalAgent,
      "sessions",
      slug,
      "a_parent.jsonl",
    );
    const parentBytes = seed(parent, "parent-id", "shared-entry");
    const externalBytes = seed(
      externalParent,
      "external-parent-id",
      "different-entry",
    );
    const childBytes = seed(
      child,
      "child-id",
      "shared-entry",
      externalParent,
    );
    const grandchildBytes = seed(
      grandchild,
      "grandchild-id",
      "shared-entry",
      join(externalAgent, "sessions", slug, "b_child.jsonl"),
    );

    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
      archiveFilter: "active",
    });
    assert.equal(rows.length, 3);
    const byId = new Map(rows.map((row) => [row.rawId, row]));
    const parentRow = byId.get("parent-id")!;
    const childRow = byId.get("child-id")!;
    const grandchildRow = byId.get("grandchild-id")!;
    assert.equal(childRow.relation, "fork");
    assert.equal(childRow.resolvedParentPath, parent);
    assert.equal(childRow.info.parentSessionPath, externalParent);
    assert.equal(grandchildRow.relation, "fork");
    assert.equal(grandchildRow.resolvedParentPath, child);
    assert.equal(descendantRecords(rows, parentRow).length, 2);
    assert.ok(parentPaths(rows).has(parent));
    assert.ok(parentPaths(rows).has(child));
    assert.deepEqual(readFileSync(parent), parentBytes);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(readFileSync(grandchild), grandchildBytes);
    assert.deepEqual(readFileSync(externalParent), externalBytes);

    assert.deepEqual(descendantFiles(dirname(parent), parent).sort(), [
      child,
      grandchild,
    ].sort());

    const archivePlan = planSubtree(parent, "archive");
    assert.equal(archivePlan.kind, "ok");
    if (archivePlan.kind !== "ok") return;
    assert.deepEqual(
      new Set(archivePlan.paths),
      new Set([parent, child, grandchild]),
    );
    const moved = archiveSessionFile(parent);
    assert.equal(moved.length, 3);
    const original = new Map([
      ["a_parent.jsonl", parentBytes],
      ["b_child.jsonl", childBytes],
      ["c_grand.jsonl", grandchildBytes],
    ]);
    for (const archived of moved) {
      const name = archived.split("/").at(-1)!;
      assert.deepEqual(readFileSync(archived), original.get(name));
    }
    const archivedChild = moved.find((path) => path.endsWith("b_child.jsonl"))!;
    assert.equal(
      JSON.parse(readFileSync(archivedChild, "utf8").split("\n")[0]!)
        .parentSession,
      externalParent,
    );
    assert.deepEqual(readFileSync(externalParent), externalBytes);

    const archivedParent = moved.find((path) =>
      path.endsWith("a_parent.jsonl"),
    )!;
    assert.equal(planSubtree(archivedParent, "restore").kind, "ok");
    const restored = restoreSessionFile(archivedParent);
    assert.equal(restored.length, 3);
    assert.deepEqual(readFileSync(parent), parentBytes);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(readFileSync(grandchild), grandchildBytes);
  }));

test("an existing ordinary external parent stays authoritative over a relative-key collision", () =>
  withAgent(async ({ dir, slug }) => {
    const parent = join(sessionsRoot(), slug, "a_parent.jsonl");
    const unrelated = join(dir, "exports", slug, "a_parent.jsonl");
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    seed(parent, "managed-parent", "managed-entry");
    seed(unrelated, "external-parent", "external-entry");
    seed(child, "child-id", "external-entry", unrelated);

    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
      archiveFilter: "active",
    });
    const childRow = rows.find((row) => row.rawId === "child-id")!;
    assert.equal(childRow.resolvedParentPath, unrelated);
    assert.equal(childRow.relation, "fork");
    const {MemoryStore} = await import("./memory-backend.ts");
    const {withLiveHandoff} = await import("../../src/fork/storage/handoff.ts");
    const backend = withLiveHandoff(new MemoryStore());
    for (const sources of [["live"], ["live", "archive"]] as const) {
      let published = false;
      const injected = await new SessionCatalog({backend}).load("current", "/project", {
        sources: [...sources],
        onProgress(items) {
          const row = items.find(item => item.rawId === "child-id");
          if (!row) return;
          published = true;
          assert.equal(row.resolvedParentPath, unrelated);
          assert.equal(row.relation, "fork");
        },
      });
      assert.ok(published);
      const row = injected.find(item => item.rawId === "child-id")!;
      assert.equal(row.resolvedParentPath, unrelated);
      assert.equal(row.relation, "fork");
    }
    assert.deepEqual(descendantFiles(dirname(parent), parent), []);
    const archivePlan = planSubtree(parent, "archive");
    if (archivePlan.kind === "ok") assert.deepEqual(archivePlan.paths, [parent]);
    const deletePlan = planSubtree(parent, "delete");
    assert.equal(deletePlan.kind, "ok");
    if (deletePlan.kind === "ok") assert.deepEqual(deletePlan.paths, [parent]);

    const deleted = deleteSessionFile(parent, deleteOptions());
    assert.equal(deleted.refused, false);
    assert.deepEqual(deleted.deleted, [parent]);
    assert.equal(existsSync(child), true);
    assert.equal(existsSync(unrelated), true);
  }));

test("existing managed parent paths remain authoritative over suffix collisions", () =>
  withAgent(async ({ slug }) => {
    const parent = join(sessionsRoot(), slug, "a_parent.jsonl");
    const unrelatedParent = join(
      sessionsRoot(),
      "other",
      slug,
      "a_parent.jsonl",
    );
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    const parentBytes = seed(parent, "parent-id", "parent-entry");
    const unrelatedBytes = seed(
      unrelatedParent,
      "unrelated-parent-id",
      "unrelated-entry",
    );
    const childBytes = seed(
      child,
      "child-id",
      "child-entry",
      unrelatedParent,
    );

    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
      archiveFilter: "active",
    });
    const childRow = rows.find((row) => row.rawId === "child-id")!;
    const parentRow = rows.find((row) => row.rawId === "parent-id")!;
    assert.equal(childRow.resolvedParentPath, unrelatedParent);
    assert.equal(descendantRecords(rows, parentRow).length, 0);
    assert.deepEqual(descendantFiles(dirname(parent), parent), []);

    const archivePlan = planSubtree(parent, "archive");
    assert.equal(archivePlan.kind, "ok");
    if (archivePlan.kind !== "ok") return;
    assert.deepEqual(archivePlan.paths, [parent]);
    const archived = archiveSessionFile(parent);
    assert.deepEqual(archived, [join(archiveRoot(), slug, "a_parent.jsonl")]);
    assert.deepEqual(readFileSync(archived[0]!), parentBytes);
    assert.equal(existsSync(child), true);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(readFileSync(unrelatedParent), unrelatedBytes);

    const restored = restoreSessionFile(archived[0]!);
    assert.deepEqual(restored, [parent]);
    assert.deepEqual(readFileSync(parent), parentBytes);
    const deletePlan = planSubtree(parent, "delete");
    assert.equal(deletePlan.kind, "ok");
    if (deletePlan.kind !== "ok") return;
    assert.deepEqual(deletePlan.paths, [parent]);
    const deleted = deleteSessionFile(parent, deleteOptions());
    assert.equal(deleted.refused, false);
    assert.deepEqual(deleted.deleted, [parent]);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), true);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(readFileSync(unrelatedParent), unrelatedBytes);
  }));

test("missing nested managed parent references do not suffix-match another path", () =>
  withAgent(async ({ slug }) => {
    const parent = join(sessionsRoot(), slug, "a_parent.jsonl");
    const missingParent = join(
      sessionsRoot(),
      "other",
      slug,
      "a_parent.jsonl",
    );
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    const parentBytes = seed(parent, "parent-id", "parent-entry");
    const childBytes = seed(
      child,
      "child-id",
      "child-entry",
      missingParent,
    );

    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
      archiveFilter: "active",
    });
    const parentRow = rows.find((row) => row.rawId === "parent-id")!;
    const childRow = rows.find((row) => row.rawId === "child-id")!;
    assert.equal(childRow.resolvedParentPath, null);
    assert.equal(descendantRecords(rows, parentRow).length, 0);
    assert.deepEqual(descendantFiles(dirname(parent), parent), []);

    const archivePlan = planSubtree(parent, "archive");
    assert.equal(archivePlan.kind, "ok");
    if (archivePlan.kind !== "ok") return;
    assert.deepEqual(archivePlan.paths, [parent]);
    const archived = archiveSessionFile(parent);
    assert.deepEqual(archived, [join(archiveRoot(), slug, "a_parent.jsonl")]);
    assert.deepEqual(readFileSync(archived[0]!), parentBytes);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(restoreSessionFile(archived[0]!), [parent]);

    const deletePlan = planSubtree(parent, "delete");
    assert.equal(deletePlan.kind, "ok");
    if (deletePlan.kind !== "ok") return;
    assert.deepEqual(deletePlan.paths, [parent]);
    const deleted = deleteSessionFile(parent, deleteOptions());
    assert.equal(deleted.refused, false);
    assert.deepEqual(deleted.deleted, [parent]);
    assert.equal(existsSync(child), true);
    assert.deepEqual(readFileSync(child), childBytes);
  }));

test("a native missing parent matches only the exact remote relative key", () =>
  withAgent(async ({ slug }) => {
    const filename = "a_remote_parent.jsonl";
    const exact = join(sessionsRoot(), slug, filename);
    const nested = join(sessionsRoot(), "other", slug, filename);
    const remote = `nas:pi-sessions/${slug}/${filename}`;
    const candidate = {
      path: remote,
      remote: true,
      key: `${slug}/${filename}`,
      id: "remote-parent-id",
      idKnown: true,
    } as const;
    assert.deepEqual(
      resolveRelativeParent(exact, {
        includeLocalRoots: false,
        candidates: [candidate],
      }).path,
      remote,
    );
    assert.equal(
      resolveRelativeParent(nested, {
        includeLocalRoots: false,
        candidates: [candidate],
      }).status,
      "none",
    );
  }));

test("ambiguous relative parent key is never linked or included in operations", () =>
  withAgent(async ({ currentAgent, externalAgent, slug }) => {
    const liveParent = join(sessionsRoot(), slug, "a_parent.jsonl");
    const archivedParent = join(archiveRoot(), slug, "a_parent.jsonl");
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    const externalParent = join(
      externalAgent,
      "sessions",
      slug,
      "a_parent.jsonl",
    );
    const liveParentBytes = seed(liveParent, "live-parent", "shared-entry");
    const archivedParentBytes = seed(
      archivedParent,
      "archive-parent",
      "shared-entry",
    );
    const externalBytes = seed(
      externalParent,
      "external-parent",
      "shared-entry",
    );
    const childBytes = seed(
      child,
      "child-id",
      "shared-entry",
      externalParent,
    );
    assert.ok(existsSync(join(currentAgent, "sessions", slug, "a_parent.jsonl")));
    assert.deepEqual(readFileSync(liveParent), liveParentBytes);

    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live", "archive"],
      archiveFilter: "all",
    });
    assert.equal(rows.length, 3);
    const childRow = rows.find((row) => row.rawId === "child-id")!;
    assert.equal(childRow.resolvedParentPath, null);
    assert.equal(childRow.relation, "subagent");
    assert.deepEqual([...parentPaths(rows)], []);
    for (const id of ["live-parent", "archive-parent"]) {
      const parentRow = rows.find((row) => row.rawId === id)!;
      assert.equal(descendantRecords(rows, parentRow).length, 0);
    }
    assert.deepEqual(descendantFiles(dirname(liveParent), liveParent), []);

    const archivePlan = planSubtree(liveParent, "archive");
    assert.equal(archivePlan.kind, "ok");
    if (archivePlan.kind !== "ok") return;
    assert.deepEqual(archivePlan.paths, [liveParent]);
    const deletePlan = planSubtree(liveParent, "delete");
    assert.equal(deletePlan.kind, "ok");
    if (deletePlan.kind !== "ok") return;
    assert.deepEqual(deletePlan.paths, [liveParent]);

    const deleted = deleteSessionFile(liveParent, deleteOptions());
    assert.equal(deleted.refused, false);
    assert.deepEqual(deleted.deleted, [liveParent]);
    assert.equal(existsSync(liveParent), false);
    assert.deepEqual(readFileSync(archivedParent), archivedParentBytes);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(readFileSync(externalParent), externalBytes);
    assert.deepEqual(readFileSync(archivedParent), archivedParentBytes);
  }));

test("protected descendant branch propagates through relative parent matches", () =>
  withAgent(async ({ externalAgent, slug }) => {
    const parent = join(sessionsRoot(), slug, "a_parent.jsonl");
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    const grandchild = join(sessionsRoot(), slug, "c_grand.jsonl");
    const parentBytes = seed(parent, "parent-id", "shared-entry");
    const childBytes = seed(
      child,
      "child-id",
      "shared-entry",
      join(externalAgent, "sessions", slug, "a_parent.jsonl"),
    );
    const grandchildBytes = seed(
      grandchild,
      "grandchild-id",
      "shared-entry",
      join(externalAgent, "sessions", slug, "b_child.jsonl"),
    );

    const files = [parent, ...descendantFiles(dirname(parent), parent)];
    assert.deepEqual(new Set(files), new Set([parent, child, grandchild]));
    assert.deepEqual(
      movableFiles(files, dirname(parent), protectedKeys([child])),
      [parent],
    );
    assert.deepEqual(
      movableFiles(
        files,
        dirname(parent),
        protectedKeys([join(externalAgent, "sessions", slug, "b_child.jsonl")]),
      ),
      [parent],
    );

    const archivePlan = planSubtree(parent, "archive", [child]);
    assert.equal(archivePlan.kind, "ok");
    if (archivePlan.kind !== "ok") return;
    assert.deepEqual(archivePlan.paths, [parent]);
    const moved = archiveSessionFile(parent, { protect: [child] });
    assert.equal(moved.length, 1);
    const archivedParent = moved[0]!;
    assert.deepEqual(readFileSync(archivedParent), parentBytes);
    assert.equal(existsSync(parent), false);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(readFileSync(grandchild), grandchildBytes);

    assert.deepEqual(restoreSessionFile(archivedParent), [parent]);
    assert.deepEqual(readFileSync(parent), parentBytes);

    assert.deepEqual(planSubtree(parent, "delete", [child]), {
      kind: "refused",
      reason: "protected",
    });
    const refusedDelete = deleteSessionFile(parent, deleteOptions([child]));
    assert.equal(refusedDelete.refused, true);
    assert.ok(existsSync(parent));
    assert.deepEqual(readFileSync(parent), parentBytes);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(readFileSync(grandchild), grandchildBytes);
  }));

test("restore excludes a protected branch discovered through relative parent refs", () =>
  withAgent(async ({ externalAgent, slug }) => {
    const parent = join(sessionsRoot(), slug, "a_parent.jsonl");
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    const grandchild = join(sessionsRoot(), slug, "c_grand.jsonl");
    const parentBytes = seed(parent, "parent-id", "shared-entry");
    const childBytes = seed(
      child,
      "child-id",
      "shared-entry",
      join(externalAgent, "sessions", slug, "a_parent.jsonl"),
    );
    const grandchildBytes = seed(
      grandchild,
      "grandchild-id",
      "shared-entry",
      join(externalAgent, "sessions", slug, "b_child.jsonl"),
    );
    const moved = archiveSessionFile(parent);
    assert.equal(moved.length, 3);
    const archivedParent = moved.find((path) =>
      path.endsWith("a_parent.jsonl"),
    )!;
    const archivedChild = moved.find((path) => path.endsWith("b_child.jsonl"))!;
    const archivedGrandchild = moved.find((path) =>
      path.endsWith("c_grand.jsonl"),
    )!;
    const liveChild = join(sessionsRoot(), slug, "b_child.jsonl");

    const plan = planSubtree(archivedParent, "restore", [liveChild]);
    assert.equal(plan.kind, "ok");
    if (plan.kind !== "ok") return;
    assert.deepEqual(plan.paths, [archivedParent]);
    assert.deepEqual(restoreSessionFile(archivedParent, { protect: [liveChild] }), [
      parent,
    ]);
    assert.deepEqual(readFileSync(parent), parentBytes);
    assert.equal(existsSync(liveChild), false);
    assert.deepEqual(readFileSync(archivedChild), childBytes);
    assert.deepEqual(readFileSync(archivedGrandchild), grandchildBytes);
  }));

test("foreign managed parent reference without a unique current candidate stays independent", () =>
  withAgent(async ({ externalAgent, slug }) => {
    const externalParent = join(
      externalAgent,
      "sessions",
      slug,
      "z_parent.jsonl",
    );
    const externalBytes = seed(
      externalParent,
      "external-parent",
      "shared-entry",
    );
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    const childBytes = seed(
      child,
      "child-id",
      "shared-entry",
      externalParent,
    );
    const localParent = join(sessionsRoot(), slug, "a_local_parent.jsonl");
    const localSubagent = join(sessionsRoot(), slug, "c_local_subagent.jsonl");
    const localParentBytes = seed(localParent, "local-parent-id", "parent-entry");
    const localSubagentBytes = seed(
      localSubagent,
      "local-subagent-id",
      "subagent-entry",
      localParent,
    );

    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
      archiveFilter: "active",
    });
    const unmatched = rows.find((row) => row.rawId === "child-id");
    const subagent = rows.find((row) => row.rawId === "local-subagent-id");
    assert.equal(unmatched?.relation, undefined);
    assert.equal(unmatched?.resolvedParentPath, null);
    assert.equal(unmatched?.info.parentSessionPath, externalParent);
    assert.equal(subagent?.relation, "subagent");
    assert.equal(subagent?.resolvedParentPath, localParent);
    const picker = new PickerState(rows, undefined, "/project");
    const collapsed = picker.rows().map((row) => row.record.rawId);
    assert.ok(collapsed.includes("child-id"));
    assert.ok(!collapsed.includes("local-subagent-id"));
    picker.setQuery("child-id");
    assert.deepEqual(
      picker.rows().map((row) => row.record.rawId),
      ["child-id"],
    );
    picker.setQuery("");
    picker.cycleExpansion();
    picker.cycleExpansion();
    assert.ok(
      picker.rows().some((row) => row.record.rawId === "local-subagent-id"),
    );
    assert.deepEqual(readFileSync(child), childBytes);
    assert.deepEqual(readFileSync(externalParent), externalBytes);
    assert.deepEqual(readFileSync(localParent), localParentBytes);
    assert.deepEqual(readFileSync(localSubagent), localSubagentBytes);
  }));

test("same-id live and archive twins still match a relative parent key once", () =>
  withAgent(async ({ externalAgent, slug }) => {
    const liveParent = join(sessionsRoot(), slug, "a_parent.jsonl");
    const archivedParent = join(archiveRoot(), slug, "a_parent.jsonl");
    const child = join(sessionsRoot(), slug, "b_child.jsonl");
    const liveParentBytes = seed(liveParent, "parent-id", "shared-entry");
    const archivedParentBytes = seed(
      archivedParent,
      "parent-id",
      "shared-entry",
    );
    const childBytes = seed(
      child,
      "child-id",
      "shared-entry",
      join(externalAgent, "sessions", slug, "a_parent.jsonl"),
    );

    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live", "archive"],
      archiveFilter: "all",
    });
    const childRow = rows.find((row) => row.rawId === "child-id")!;
    assert.equal(childRow.relation, "fork");
    assert.equal(childRow.resolvedParentPath, liveParent);
    assert.deepEqual(readFileSync(liveParent), liveParentBytes);
    assert.deepEqual(readFileSync(archivedParent), archivedParentBytes);
    assert.deepEqual(readFileSync(child), childBytes);
  }));
