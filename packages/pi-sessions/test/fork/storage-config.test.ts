import assert from "node:assert/strict";
import fs, {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import {
  archiveSessionFile,
  descendantFiles,
  findCompanions,
  restoreSessionFile,
  runArchiveWithResult,
} from "../../src/archive.ts";
import { deferArchive, runSessions } from "../../src/commands.ts";
import {
  ARCHIVE_DIR_ENV,
  ArchiveConfigError,
  CROSS_DEVICE_HINT,
  CrossDeviceArchiveError,
  parseArchiveLocation,
  resolveArchiveLocation,
} from "../../src/fork/storage/config.ts";
import {
  rebuildSidecarSync,
  sidecarPath,
} from "../../src/fork/archive-sidecar.ts";
import { resume } from "../../src/fork/resume.ts";
import { planSubtree } from "../../src/fork/subtree-plan.ts";
import { archiveRoot, cwdDirName, sessionsRoot } from "../../src/paths.ts";
import type { SessionRecord } from "../../src/types.ts";

const CWD = "/project";
const ID = "01a0aaaa-0000-7000-8000-000000000011";
const slug = cwdDirName(CWD);

function seed(file: string, id: string, parent?: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id,
      cwd: CWD,
      timestamp: "2025-01-01",
      ...(parent ? { parentSession: parent } : {}),
    })}\n`,
  );
}

interface EnvState {
  agentDir?: string;
  archiveDir?: string;
  home?: string;
}

function saveEnv(): EnvState {
  return {
    agentDir: process.env.PI_CODING_AGENT_DIR,
    archiveDir: process.env[ARCHIVE_DIR_ENV],
    home: process.env.HOME,
  };
}

function restoreEnv(state: EnvState): void {
  if (state.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = state.agentDir;
  if (state.archiveDir === undefined) delete process.env[ARCHIVE_DIR_ENV];
  else process.env[ARCHIVE_DIR_ENV] = state.archiveDir;
  if (state.home === undefined) delete process.env.HOME;
  else process.env.HOME = state.home;
}

function withAgent(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "storage-config-"));
  const state = saveEnv();
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env[ARCHIVE_DIR_ENV];
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      restoreEnv(state);
      rmSync(dir, { recursive: true, force: true });
    });
}

function fakeStat<T extends fs.Stats>(value: T, dev: number): T {
  return new Proxy(value, {
    get(target, property) {
      if (property === "dev") return dev;
      const field = Reflect.get(target, property, target);
      return typeof field === "function" ? field.bind(target) : field;
    },
  });
}

function createCrossDeviceRoot(agentDir: string): {
  root: string;
  cleanup: () => void;
} {
  const tmpDev = statSync(agentDir).dev;
  for (const candidate of ["/dev/shm", "/run/shm"]) {
    try {
      if (
        statSync(candidate).isDirectory() &&
        statSync(candidate).dev !== tmpDev
      ) {
        const root = mkdtempSync(join(candidate, "pi-sessions-cross-"));
        return {
          root,
          cleanup: () => rmSync(root, { recursive: true, force: true }),
        };
      }
    } catch {
      /* Try the next cross-device candidate. */
    }
  }
  const root = mkdtempSync(join(tmpdir(), "pi-sessions-cross-"));
  const fakeDev = tmpDev + 100_003;
  const mutableFs = fs as unknown as {
    statSync: typeof fs.statSync;
    lstatSync: typeof fs.lstatSync;
  };
  const originalStat = mutableFs.statSync;
  const originalLstat = mutableFs.lstatSync;
  const underRoot = (path: unknown): boolean => {
    let value: string;
    if (typeof path === "string") value = resolve(path);
    else if (Buffer.isBuffer(path)) value = resolve(path.toString());
    else if (path instanceof URL) value = resolve(path.pathname);
    else value = resolve(String(path));
    return value === resolve(root) || value.startsWith(`${resolve(root)}${sep}`);
  };
  mutableFs.statSync = ((path: Parameters<typeof fs.statSync>[0], ...args: any[]) => {
    const value = (originalStat as Function)(path, ...args);
    return underRoot(path) ? fakeStat(value as fs.Stats, fakeDev) : value;
  }) as typeof fs.statSync;
  mutableFs.lstatSync = ((path: Parameters<typeof fs.lstatSync>[0], ...args: any[]) => {
    const value = (originalLstat as Function)(path, ...args);
    return underRoot(path) ? fakeStat(value as fs.Stats, fakeDev) : value;
  }) as typeof fs.lstatSync;
  syncBuiltinESMExports();
  return {
    root,
    cleanup: () => {
      mutableFs.statSync = originalStat;
      mutableFs.lstatSync = originalLstat;
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function recordFor(file: string): SessionRecord {
  return {
    info: {
      path: file,
      id: ID,
      cwd: CWD,
      created: new Date("2025-01-01T00:00:00Z"),
      modified: new Date("2025-01-01T00:00:00Z"),
      messageCount: 1,
      firstMessage: "hello",
      allMessagesText: "hello",
    },
    archived: true,
    archiveDate: new Date("2025-01-01T00:00:00Z"),
  };
}

test("default, absolute, and home archive roots resolve and same-disk moves work", () =>
  withAgent((dir) => {
    assert.equal(archiveRoot(), join(dir, "sessions-archive"));
    assert.deepEqual(resolveArchiveLocation(), {
      kind: "local",
      root: join(dir, "sessions-archive"),
    });

    const absolute = join(dir, "absolute-archive");
    process.env[ARCHIVE_DIR_ENV] = absolute;
    assert.equal(archiveRoot(), resolve(absolute));
    assert.deepEqual(resolveArchiveLocation(), {
      kind: "local",
      root: resolve(absolute),
    });

    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env[ARCHIVE_DIR_ENV] = "~/pi-sessions-archive";
    assert.equal(archiveRoot(), join(home, "pi-sessions-archive"));
    assert.deepEqual(parseArchiveLocation("~/x", { homeDir: home }), {
      kind: "local",
      root: join(home, "x"),
    });

    // Same-device local archive and restore use the configured root.
    process.env[ARCHIVE_DIR_ENV] = absolute;
    const live = join(sessionsRoot(), slug, `a_${ID}.jsonl`);
    seed(live, ID);
    const archived = join(absolute, slug, `a_${ID}.jsonl`);
    assert.deepEqual(archiveSessionFile(live, { now: new Date("2025-02-01") }), [
      archived,
    ]);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(archived), true);
    assert.deepEqual(restoreSessionFile(archived), [live]);
    assert.equal(existsSync(archived), false);
    assert.equal(existsSync(live), true);
  }));

test("rclone locations parse literally and reject credentials, options, and escaping paths", () =>
  withAgent((dir) => {
    assert.deepEqual(resolveArchiveLocation({ agentDir: dir }), {
      kind: "local",
      root: join(dir, "sessions-archive"),
    });
    assert.deepEqual(parseArchiveLocation("rclone://nas/pi-sessions"), {
      kind: "rclone",
      remote: "nas",
      directory: "pi-sessions",
      target: "nas:pi-sessions",
    });
    assert.throws(
      () => parseArchiveLocation("rclone://secret-user@nas/pi-sessions"),
      (error: unknown) =>
        error instanceof ArchiveConfigError &&
        !error.message.includes("secret-user"),
    );
    for (const invalid of [
      "rclone:///pi-sessions",
      "rclone://nas",
      "rclone://nas/",
      "rclone://nas//pi-sessions",
      "rclone://nas/../other",
      "rclone://nas/./other",
      "rclone://__VG_URL_CREDENTIALS_abc123@nas/pi-sessions",
      "rclone://nas/pi-sessions?config=/tmp/x",
      "rclone://nas/pi-sessions#fragment",
      "rclone:nas/pi-sessions",
      "rclone://nas/pi:sessions",
      "rclone://user@nas/pi-sessions",
    ]) {
      assert.throws(
        () => parseArchiveLocation(invalid),
        (error: unknown) =>
          error instanceof ArchiveConfigError &&
          /rclone|archive/i.test(error.message),
        invalid,
      );
    }
    process.env[ARCHIVE_DIR_ENV] = "rclone://nas/pi-sessions";
    assert.throws(
      () => archiveRoot(),
      (error: unknown) =>
        error instanceof ArchiveConfigError && /remote|local/i.test(error.message),
    );
  }));

test("invalid local configuration fails closed without falling back to the default root", () =>
  withAgent((dir) => {
    for (const invalid of [
      "",
      "   ",
      "relative/archive",
      "~someone/archive",
    ]) {
      process.env[ARCHIVE_DIR_ENV] = invalid;
      assert.throws(
        () => resolveArchiveLocation(),
        ArchiveConfigError,
        JSON.stringify(invalid),
      );
      assert.throws(() => archiveRoot(), ArchiveConfigError);
    }

    for (const overlap of [
      dir,
      join(dir, "sessions"),
      join(dir, "sessions", "inner"),
    ]) {
      process.env[ARCHIVE_DIR_ENV] = overlap;
      assert.throws(
        () => resolveArchiveLocation(),
        (error: unknown) =>
          error instanceof ArchiveConfigError && /overlap/i.test(error.message),
        overlap,
      );
    }

    mkdirSync(join(dir, "sessions"), { recursive: true });
    symlinkSync(join(dir, "sessions"), join(dir, "alias-archive"));
    process.env[ARCHIVE_DIR_ENV] = join(dir, "alias-archive");
    assert.throws(
      () => resolveArchiveLocation(),
      (error: unknown) =>
        error instanceof ArchiveConfigError && /overlap/i.test(error.message),
    );

    const live = join(sessionsRoot(), slug, `bad_${ID}.jsonl`);
    seed(live, ID);
    process.env[ARCHIVE_DIR_ENV] = "relative/archive";
    assert.throws(() => archiveSessionFile(live), ArchiveConfigError);
    assert.equal(existsSync(live), true);
  }));

test("a local archive root must be a directory when it already exists", () =>
  withAgent((dir) => {
    const file = join(dir, "archive-file");
    writeFileSync(file, "not a directory");
    assert.throws(
      () => parseArchiveLocation(file, { validateOverlap: false }),
      (error: unknown) =>
        error instanceof ArchiveConfigError && /must be a directory/i.test(error.message),
    );
    const missing = join(dir, "missing-archive");
    assert.deepEqual(parseArchiveLocation(missing, { validateOverlap: false }), {
      kind: "local",
      root: missing,
    });
  }));

test("switching archive roots does not migrate, merge, or prompt about the old library", () =>
  withAgent(async (dir) => {
    const oldArchive = join(dir, "sessions-archive", slug, `old_${ID}.jsonl`);
    seed(oldArchive, "old");
    const oldBytes = readFileSync(oldArchive, "utf8");
    const nextRoot = join(dir, "next-archive");
    process.env[ARCHIVE_DIR_ENV] = nextRoot;

    const notices: string[] = [];
    let shown: string[] = [];
    const ctx = {
      mode: "print",
      cwd: CWD,
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (message: string) => notices.push(message),
        select: async (_title: string, labels: string[]) => {
          shown = labels;
          return undefined;
        },
      },
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "archived");
    assert.deepEqual(shown, []);
    assert.equal(
      notices.some((message) => /migrat|move|旧|迁移/i.test(message)),
      false,
    );
    assert.equal(readFileSync(oldArchive, "utf8"), oldBytes);
    assert.equal(existsSync(nextRoot), false);

    const live = join(sessionsRoot(), slug, `new_${ID}.jsonl`);
    seed(live, "new");
    assert.deepEqual(archiveSessionFile(live), [
      join(nextRoot, slug, `new_${ID}.jsonl`),
    ]);
    assert.equal(readFileSync(oldArchive, "utf8"), oldBytes);
    assert.equal(existsSync(live), false);
  }));

test("defer reports invalid archive configuration instead of a root overlap", () =>
  withAgent(() => {
    process.env[ARCHIVE_DIR_ENV] = "rclone://secret-user@nas/pi-sessions";
    const notices: string[] = [];
    const ctx = {
      cwd: CWD,
      sessionManager: {
        getSessionFile: () => join(sessionsRoot(), slug, `defer_${ID}.jsonl`),
        getSessionId: () => ID,
      },
      ui: { notify: (message: string) => notices.push(message) },
    } as unknown as ExtensionCommandContext;
    assert.equal(deferArchive({} as ExtensionAPI, ctx), false);
    assert.deepEqual(notices, [
      "Invalid archive configuration (PI_SESSIONS_ARCHIVE_DIR)",
    ]);
  }));

test("cross-device archive and restore preflights refuse before changing source, target, or sidecar",  () =>
  withAgent((dir) => {
    const cross = createCrossDeviceRoot(dir);
    try {
      process.env[ARCHIVE_DIR_ENV] = cross.root;
      assert.equal(archiveRoot(), cross.root);
      const live = join(sessionsRoot(), slug, `a_${ID}.jsonl`);
      const archived = join(cross.root, slug, `a_${ID}.jsonl`);
      seed(live, "live-source");
      seed(archived, "existing-archive-target");
      const sidecar = sidecarPath(archived);
      assert.equal(
        rebuildSidecarSync(archived, {
          archivedAt: "2025-03-01T00:00:00.000Z",
        }).status,
        "written",
      );
      const liveBefore = readFileSync(live);
      const targetBefore = readFileSync(archived);
      const sidecarBefore = readFileSync(sidecar);

      assert.deepEqual(planSubtree(live, "archive"), {
        kind: "refused",
        reason: "cross-device",
      });
      assert.throws(
        () => archiveSessionFile(live),
        (error: unknown) =>
          error instanceof CrossDeviceArchiveError &&
          /rclone/i.test(error.message),
      );
      assert.deepEqual(readFileSync(live), liveBefore);
      assert.deepEqual(readFileSync(archived), targetBefore);
      assert.deepEqual(readFileSync(sidecar), sidecarBefore);

      // Restore direction: an existing live target and the archived sidecar
      // must also stay untouched when the configured archive is cross-device.
      const archivedRestore = join(cross.root, slug, `b_${ID}.jsonl`);
      const liveRestore = join(sessionsRoot(), slug, `b_${ID}.jsonl`);
      seed(archivedRestore, "archived-restore-source");
      seed(liveRestore, "existing-live-target");
      const restoreSidecar = sidecarPath(archivedRestore);
      assert.equal(
        rebuildSidecarSync(archivedRestore, {
          archivedAt: "2025-03-02T00:00:00.000Z",
        }).status,
        "written",
      );
      const restoreSourceBefore = readFileSync(archivedRestore);
      const liveTargetBefore = readFileSync(liveRestore);
      const restoreSidecarBefore = readFileSync(restoreSidecar);

      assert.deepEqual(planSubtree(archivedRestore, "restore"), {
        kind: "refused",
        reason: "cross-device",
      });
      assert.throws(
        () => restoreSessionFile(archivedRestore),
        (error: unknown) =>
          error instanceof CrossDeviceArchiveError &&
          /rclone/i.test(error.message),
      );
      assert.deepEqual(readFileSync(archivedRestore), restoreSourceBefore);
      assert.deepEqual(readFileSync(liveRestore), liveTargetBefore);
      assert.deepEqual(readFileSync(restoreSidecar), restoreSidecarBefore);
    } finally {
      cross.cleanup();
    }
  }));

test("EXDEV in a descendant session or companion move propagates with partial state", () =>
  withAgent(() => {
    const parent = join(sessionsRoot(), slug, `a_parent_${ID}.jsonl`);
    const child = join(sessionsRoot(), slug, `b_child_${ID}.jsonl`);
    seed(parent, "parent-id");
    seed(child, "child-id", parent);
    assert.deepEqual(descendantFiles(dirname(parent), parent), [child]);
    const originalRename = fs.renameSync;
    const mutableFs = fs as unknown as { renameSync: typeof fs.renameSync };
    mutableFs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
      if (String(source).endsWith(basename(child))) {
        const error = new Error("cross-device") as NodeJS.ErrnoException;
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(source, target);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      const result = runArchiveWithResult(parent);
      assert.ok(result.error instanceof CrossDeviceArchiveError, String(result.error));
      assert.match((result.error as Error).message, /rclone/i);
      assert.equal(existsSync(join(archiveRoot(), slug, basename(parent))), true);
      assert.equal(existsSync(child), true);
      assert.equal(result.mutationResult.partial, true);
    } finally {
      mutableFs.renameSync = originalRename;
      syncBuiltinESMExports();
    }

    const companionSession = join(sessionsRoot(), slug, `c_companion_${ID}.jsonl`);
    const companionDir = join(sessionsRoot(), slug, basename(companionSession, ".jsonl"));
    seed(companionSession, "companion-id");
    mkdirSync(companionDir, { recursive: true });
    writeFileSync(join(companionDir, "note.txt"), "keep on EXDEV\n");
    assert.deepEqual(findCompanions(dirname(companionSession), companionSession), [basename(companionDir)]);
    mutableFs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
      if (String(target).endsWith(basename(companionDir))) {
        const error = new Error("cross-device") as NodeJS.ErrnoException;
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(source, target);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      const result = runArchiveWithResult(companionSession);
      assert.ok(result.error instanceof CrossDeviceArchiveError, String(result.error));
      assert.match((result.error as Error).message, /rclone/i);
      assert.equal(existsSync(join(archiveRoot(), slug, basename(companionSession))), true);
      assert.equal(existsSync(join(companionDir, "note.txt")), true);
      assert.equal(result.mutationResult.partial, true);
    } finally {
      mutableFs.renameSync = originalRename;
      syncBuiltinESMExports();
    }
  }));

test("Ctrl+A shows the cross-device rclone message instead of invalid destination",  () =>
  withAgent(async (dir) => {
    const cross = createCrossDeviceRoot(dir);
    try {
      process.env[ARCHIVE_DIR_ENV] = cross.root;
      const live = join(sessionsRoot(), slug, `ui_${ID}.jsonl`);
      seed(live, ID);
      writeFileSync(
        live,
        `${readFileSync(live, "utf8")}${JSON.stringify({
          type: "message",
          id: "m-ui",
          message: { role: "user", content: "cross-device-title" },
        })}\n`,
      );
      const before = readFileSync(live);
      const notices: string[] = [];
      let attempted = false;
      let frameAfter = "";
      const theme = {
        fg: (_: string, value: string) => value,
        bg: (_: string, value: string) => value,
        bold: (value: string) => value,
      };
      const bindings = {
        matches: (data: string, action: string) =>
          action === "tui.select.cancel" && data === "\u001b",
      };
      const ctx = {
        mode: "tui",
        cwd: CWD,
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify: (message: string) => notices.push(message),
          custom: (factory: Function) =>
            new Promise((done) => {
              let picker: {
                render(width: number): string[];
                handleInput(data: string): void;
              };
              let queued = false;
              const tui = {
                requestRender() {
                  if (queued) return;
                  queued = true;
                  setTimeout(() => {
                    queued = false;
                    const frame = picker.render(120).join("\n");
                    if (
                      !attempted &&
                      !frame.includes("Loading") &&
                      frame.includes("cross-device-title")
                    ) {
                      attempted = true;
                      picker.handleInput("\u0001");
                    } else if (attempted && notices.length > 0) {
                      frameAfter = picker.render(120).join("\n");
                      picker.handleInput("\u001b");
                    }
                  }, 16);
                },
              };
              picker = factory(tui, theme, bindings, done);
              picker.render(120);
              setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
            }),
        },
      } as unknown as ExtensionCommandContext;

      await runSessions({} as ExtensionAPI, ctx, "");

      assert.equal(attempted, true);
      assert.ok(notices.includes(CROSS_DEVICE_HINT), JSON.stringify(notices));
      assert.equal(
        notices.some((message) => message.includes("Invalid session destination")),
        false,
      );
      assert.doesNotMatch(frameAfter, /Archive this session\?/);
      assert.deepEqual(readFileSync(live), before);
      assert.equal(
        existsSync(join(cross.root, slug, `ui_${ID}.jsonl`)),
        false,
      );
    } finally {
      cross.cleanup();
    }
  }));

test("Enter resume prechecks cross-device restore before revoking shared-inode sidecars", () =>
  withAgent(async (dir) => {
    const cross = createCrossDeviceRoot(dir);
    try {
      process.env[ARCHIVE_DIR_ENV] = cross.root;
      const archived = join(cross.root, slug, `c_${ID}.jsonl`);
      const sibling = join(cross.root, "other", "d.jsonl");
      seed(archived, ID);
      mkdirSync(dirname(sibling), { recursive: true });
      linkSync(archived, sibling);
      const sidecarA = sidecarPath(archived);
      const sidecarB = sidecarPath(sibling);
      assert.equal(
        rebuildSidecarSync(archived, {
          archivedAt: "2025-04-01T00:00:00.000Z",
        }).status,
        "written",
      );
      assert.equal(
        rebuildSidecarSync(sibling, {
          archivedAt: "2025-04-02T00:00:00.000Z",
        }).status,
        "written",
      );
      const archivedBefore = readFileSync(archived);
      const siblingBefore = readFileSync(sibling);
      const sidecarABefore = readFileSync(sidecarA);
      const sidecarBBefore = readFileSync(sidecarB);
      const notices: string[] = [];
      let switched = false;
      const ctx = {
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify: (message: string) => notices.push(message),
        },
        switchSession: async () => {
          switched = true;
          return { cancelled: false };
        },
      } as unknown as ExtensionCommandContext;

      await resume(ctx, recordFor(archived));

      assert.equal(switched, false);
      assert.ok(notices.some((message) => /rclone/i.test(message)));
      assert.deepEqual(readFileSync(archived), archivedBefore);
      assert.deepEqual(readFileSync(sibling), siblingBefore);
      assert.deepEqual(readFileSync(sidecarA), sidecarABefore);
      assert.deepEqual(readFileSync(sidecarB), sidecarBBefore);
      assert.equal(existsSync(join(sessionsRoot(), slug, `c_${ID}.jsonl`)), false);
    } finally {
      cross.cleanup();
    }
  }));

test("an unexpected EXDEV rename failure reports the rclone hint and leaves the source intact", () =>
  withAgent((dir) => {
    const live = join(sessionsRoot(), slug, `e_${ID}.jsonl`);
    seed(live, ID);
    const before = readFileSync(live);
    const originalRename = fs.renameSync;
    const mutableFs = fs as unknown as { renameSync: typeof fs.renameSync };
    mutableFs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
      if (String(target).includes("sessions-archive")) {
        const error = new Error("cross-device link not permitted") as NodeJS.ErrnoException;
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(source, target);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => archiveSessionFile(live),
        (error: unknown) =>
          error instanceof CrossDeviceArchiveError &&
          /rclone/i.test(error.message),
      );
      assert.deepEqual(readFileSync(live), before);
      assert.equal(existsSync(join(dir, "sessions-archive", slug, `e_${ID}.jsonl`)), false);
      rmSync(live);

      // Restore direction wraps an injected EXDEV the same way and keeps the
      // archived source and sidecar.
      const archived = join(dir, "sessions-archive", slug, `e_${ID}.jsonl`);
      seed(archived, ID);
      assert.equal(
        rebuildSidecarSync(archived, {
          archivedAt: "2025-05-01T00:00:00.000Z",
        }).status,
        "written",
      );
      const archivedBefore = readFileSync(archived);
      const archivedSidecar = sidecarPath(archived);
      const archivedSidecarBefore = readFileSync(archivedSidecar);
      mutableFs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
        if (String(target).startsWith(sessionsRoot())) {
          const error = new Error(
            "cross-device link not permitted",
          ) as NodeJS.ErrnoException;
          error.code = "EXDEV";
          throw error;
        }
        return originalRename(source, target);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      assert.throws(
        () => restoreSessionFile(archived),
        (error: unknown) =>
          error instanceof CrossDeviceArchiveError &&
          /rclone/i.test(error.message),
      );
      assert.deepEqual(readFileSync(archived), archivedBefore);
      assert.deepEqual(readFileSync(archivedSidecar), archivedSidecarBefore);
      assert.equal(existsSync(live), false);
    } finally {
      mutableFs.renameSync = originalRename;
      syncBuiltinESMExports();
    }
  }));

test("archive factory: stable descriptors, capabilities and no implicit probes or fallback", () =>
  withAgent(async dir => {
    const { createArchiveBackend } = await import("../../src/fork/storage/factory.ts");
    const { createRcloneClient } = await import("../../src/fork/rclone/client.ts");
    const local = createArchiveBackend();
    assert.equal(local.descriptor.displayName, join(dir, "sessions-archive"));
    assert.equal(local.descriptor.capabilities.rename, true);
    assert.equal(local.descriptor.capabilities.batchPreview, "verified");
    assert.deepEqual(structuredClone(local.descriptor), createArchiveBackend().descriptor);
    process.env[ARCHIVE_DIR_ENV] = join(dir, "custom");
    assert.notEqual(createArchiveBackend().descriptor.id, local.descriptor.id);
    process.env[ARCHIVE_DIR_ENV] = "rclone://nas/sessions";
    let accessed = false;
    const client = new Proxy(createRcloneClient(), {
      get(target, key) { accessed = true; return Reflect.get(target, key); },
    });
    const remote = createArchiveBackend(undefined, client);
    assert.equal(remote.descriptor.displayName, process.env[ARCHIVE_DIR_ENV]);
    assert.deepEqual(remote.descriptor.capabilities, {
      rename: false, batchPreview: "deferred", deleteScope: "selected-side",
    });
    assert.equal(accessed, false);
    process.env[ARCHIVE_DIR_ENV] = "rclone://invalid";
    assert.throws(() => createArchiveBackend(), ArchiveConfigError);
  }));

for (const batch of [false, true]) {
  test(`native plan reports the completed parent, EXDEV child and unattempted sibling (batch=${batch})`, () =>
    withAgent(async () => {
      const { createArchiveBackend } = await import('../../src/fork/storage/factory.ts');
      const backend = createArchiveBackend();
      const dir = join(sessionsRoot(), slug);
      const parent = join(dir, `a_parent_${ID}.jsonl`);
      seed(parent, 'parent-id');
      for (const name of ['b', 'c']) seed(join(dir, `${name}_child_${ID}.jsonl`), name, parent);
      const children = descendantFiles(dir, parent);
      assert.equal(children.length, 2);
      const sources = [parent, ...children];
      const plan = await backend.prepare({ action: 'archive', sources }, batch ? { beforeWrite() {} } : {});
      const original = fs.renameSync;
      const mutable = fs as unknown as { renameSync: typeof fs.renameSync };
      mutable.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
        if (String(source).endsWith(basename(children[0]!)))
          throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
        original(source, target);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      try {
        const progress: number[] = [];
        const results = await plan.execute({ progress: (done) => progress.push(done) });
        assert.deepEqual(results.map(item => item.status), ['completed', 'failed', 'unattempted']);
        assert.deepEqual(progress, [1]);
        assert.equal((await backend.getSession(results[0]!.published!)).metadata?.id, 'parent-id');
        assert.equal(results[1]?.stage, 'publish');
        assert.match(results[1]?.error ?? '', /rclone/i);
        assert.deepEqual(sources.map(path => existsSync(path)), [false, true, true]);
      } finally {
        mutable.renameSync = original;
        syncBuiltinESMExports();
      }
    }));
}
