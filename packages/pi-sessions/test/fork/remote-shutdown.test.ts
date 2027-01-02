import { setReadProbe } from "../../src/fork/io-probe.ts";
import assert from "node:assert/strict";
import fs, { chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import piSessions from "../../src/index.ts";
import { runSessions } from "../../src/commands.ts";
import { cwdDirName, sessionsRoot } from "../../src/paths.ts";
import { readPending, setPending } from "../../src/state.ts";
import {
  remoteSessionLayout,
  REMOTE_SUMMARY_VERSION,
  serializeRemoteSummary,
  type RemoteSessionLayout,
  type RemoteSummary,
} from "../../src/fork/storage/remote.ts";

const FIXTURE = resolve(
  import.meta.dirname,
  "fixtures",
  "fake-rclone.mjs",
);
const CWD = "/remote-project";
const SLUG = cwdDirName(CWD);
const LOCATION = {
  kind: "rclone" as const,
  remote: "nas",
  directory: "pi-sessions",
  target: "nas:pi-sessions",
};

interface Fixture {
  dir: string;
  agentDir: string;
  fakeRoot: string;
  cli: string;
  log: string;
}

interface PluginHarness {
  handlers: Map<string, Function>;
  commands: Map<string, { handler: Function }>;
  tools: Map<string, { execute: Function }>;
}

interface TestContext {
  ctx: ExtensionContext;
  notices: string[];
}

async function withFixture(
  fn: (fixture: Fixture) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "remote-shutdown-"));
  const savedEnv = { ...process.env };
  const agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/pi-sessions";
  const fakeRoot = join(dir, "fake-remote");
  mkdirSync(fakeRoot, { recursive: true });
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const cli = join(binDir, "rclone");
  writeFileSync(cli, readFileSync(FIXTURE));
  chmodSync(cli, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  const log = join(dir, "invocations.jsonl");
  process.env.FAKE_RCLONE_ROOT = fakeRoot;
  process.env.FAKE_RCLONE_LOG = log;
  const fixture: Fixture = { dir, agentDir, fakeRoot, cli, log };
  try {
    await fn(fixture);
  } finally {
    for (const key of Object.keys(process.env))
      if (!(key in savedEnv)) delete process.env[key];
    for (const [key, value] of Object.entries(savedEnv))
      process.env[key] = value;
    rmSync(dir, { recursive: true, force: true });
  }
}

function sessionText(
  id: string,
  messages: readonly string[],
  cwd = CWD,
  parentSession?: string,
): string {
  const header = {
    type: "session",
    version: 3,
    id,
    cwd,
    timestamp: "2025-01-01T00:00:00.000Z",
    ...(parentSession === undefined ? {} : { parentSession }),
  };
  const lines = [JSON.stringify(header)];
  messages.forEach((text, index) => {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${index + 1}`,
        parentId: index === 0 ? null : `m${index}`,
        timestamp: new Date(
          Date.UTC(2025, 0, 1, 0, 0, index + 1),
        ).toISOString(),
        message: { role: "user", content: text },
      }),
    );
  });
  return `${lines.join("\n")}\n`;
}

function seedLive(
  filename: string,
  id: string,
  messages: readonly string[] = ["hello"],
  parentSession?: string,
): string {
  const file = join(sessionsRoot(), SLUG, filename);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    sessionText(id, messages, CWD, parentSession),
  );
  return file;
}

function seedCompanion(file: string, relativePath: string, content: string): string {
  const path = join(dirname(file), ...relativePath.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function remoteLocal(fixture: Fixture, remotePath: string): string {
  const index = remotePath.indexOf(":");
  assert.ok(index > 0, `not a remote path: ${remotePath}`);
  return join(fixture.fakeRoot, remotePath.slice(index + 1));
}

function layoutFor(
  filename: string,
  location = LOCATION,
): RemoteSessionLayout {
  return remoteSessionLayout(location, { slug: SLUG, filename });
}

function pluginHarness(): PluginHarness {
  const handlers = new Map<string, Function>();
  const commands = new Map<string, { handler: Function }>();
  const tools = new Map<string, { execute: Function }>();
  const pi = {
    registerCommand: (name: string, definition: { handler: Function }) => {
      commands.set(name, definition);
    },
    registerTool: (definition: { name: string; execute: Function }) => {
      tools.set(definition.name, definition);
    },
    on: (event: string, handler: Function) => handlers.set(event, handler),
    getSessionName: () => "work",
    appendEntry: () => {},
  } as unknown as ExtensionAPI;
  piSessions(pi);
  return { handlers, commands, tools };
}

function makeContext(
  file: string,
  id: string,
  options: { hasUI?: boolean; mode?: string } = {},
): TestContext {
  const notices: string[] = [];
  const ctx = {
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    cwd: CWD,
    sessionManager: {
      getSessionFile: () => file,
      getSessionId: () => id,
    },
    ui: {
      notify: (message: string) => notices.push(message),
    },
  } as unknown as ExtensionContext;
  return { ctx, notices };
}

async function captureStderr(
  fn: () => Promise<unknown> | void,
): Promise<string> {
  const original = process.stderr.write;
  let output = "";
  process.stderr.write = ((
    chunk: string | Uint8Array,
    ..._args: unknown[]
  ) => {
    output +=
      typeof chunk === "string"
        ? chunk
        : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
    return output;
  } finally {
    process.stderr.write = original;
  }
}

const theme = {
  fg: (_: string, value: string) => value,
  bg: (_: string, value: string) => value,
  bold: (value: string) => value,
};
const keybindings = {
  matches: (data: string, action: string) =>
    (action === "tui.select.cancel" && data === "\u001b") ||
    (action === "tui.select.confirm" && data === "\r") ||
    (action === "app.session.archive" && data === "\u0001"),
};

interface PickerHandle {
  handleInput(data: string): void;
  render(width: number): string[];
}

async function runCurrentPicker(
  file: string,
  id: string,
  title: string,
): Promise<{ notices: string[] }> {
  const notices: string[] = [];
  let stage = 0;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: CWD,
    sessionManager: {
      getSessionFile: () => file,
      getSessionId: () => id,
    },
    ui: {
      notify: (message: string) => notices.push(message),
      custom: (factory: Function) =>
        new Promise((done) => {
          let picker: PickerHandle;
          let queued = false;
          let finished = false;
          const tui = {
            requestRender() {
              if (queued || finished) return;
              queued = true;
              setTimeout(() => {
                queued = false;
                if (finished) return;
                const frame = picker.render(120).join("\n");
                if (
                  stage === 0 &&
                  !frame.includes("Loading") &&
                  frame.includes(title)
                ) {
                  stage = 1;
                  picker.handleInput("\u0001");
                } else if (
                  stage === 1 &&
                  frame.includes("Archive the current session when it closes?")
                ) {
                  stage = 2;
                  picker.handleInput("\r");
                } else if (
                  stage === 2 &&
                  notices.some((message) =>
                    message.includes("Session will be archived when it closes"),
                  )
                ) {
                  stage = 3;
                  picker.handleInput("\u001b");
                }
              }, 16);
            },
          };
          picker = factory(tui, theme, keybindings, (result: unknown) => {
            finished = true;
            done(result);
          });
          picker.render(120);
          setTimeout(() => {
            if (!finished) picker.handleInput("\u001b");
          }, 30_000).unref();
        }),
    },
    switchSession: async () => ({ cancelled: false }),
  } as unknown as ExtensionCommandContext;
  await runSessions({} as ExtensionAPI, ctx, "active");
  return { notices };
}

test("session start preserves pending on invalid archive configuration without exposing it", () =>
  withFixture(async () => {
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://secret-user@nas/pi-sessions";
    const file = seedLive("a_session_start_invalid.jsonl", "session-start-invalid");
    setPending("session-start-invalid", {
      path: file,
      cwd: CWD,
      requestedAt: new Date().toISOString(),
    });
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "session-start-invalid");
    plugin.handlers.get("session_start")!({ reason: "startup" }, ctx);
    assert.ok(notices.some((message) => /invalid archive configuration/i.test(message)));
    assert.doesNotMatch(notices.join("\n"), /secret-user/);
    assert.ok(readPending()["session-start-invalid"]);
    assert.equal(existsSync(file), true);
  }));

test("shutdown reports invalid archive configuration on quit without calling it an overlap", () =>
  withFixture(async () => {
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://secret-user@nas/pi-sessions";
    const file = seedLive("a_invalid_config.jsonl", "invalid-config-id");
    setPending("invalid-config-id", {
      path: file,
      cwd: CWD,
      requestedAt: new Date().toISOString(),
    });
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "invalid-config-id");
    const stderr = await captureStderr(async () => {
      await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    });
    assert.match(stderr, /invalid archive configuration/i);
    assert.doesNotMatch(stderr, /roots overlap|secret-user/i);
    assert.deepEqual(notices, []);
    assert.equal(existsSync(file), true);
  }));

test("reload and same-file shutdown leave remote pending archives untouched", () =>
  withFixture(async (fixture) => {
    const file = seedLive("a_skip.jsonl", "skip-id", ["skip shutdown"]);
    setPending("skip-id", {
      path: file,
      cwd: CWD,
      requestedAt: new Date().toISOString(),
    });
    const plugin = pluginHarness();
    const { ctx } = makeContext(file, "skip-id");
    await plugin.handlers.get("session_shutdown")!({ reason: "reload" }, ctx);
    assert.equal(existsSync(file), true);
    assert.ok(readPending()["skip-id"]);
    assert.equal(existsSync(fixture.log), false);
    await plugin.handlers.get("session_shutdown")!(
      { reason: "new", targetSessionFile: file },
      ctx,
    );
    assert.equal(existsSync(file), true);
    assert.ok(readPending()["skip-id"]);
    assert.equal(existsSync(fixture.log), false);
  }));

test("confirmed absence clears the remote pending marker without rclone requests", () =>
  withFixture(async (fixture) => {
    const file = seedLive("a_missing_shutdown.jsonl", "missing-shutdown-id");
    setPending("missing-shutdown-id", {
      path: file,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    rmSync(file);
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "missing-shutdown-id");
    const stderr = await captureStderr(async () => {
      await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    });
    assert.equal(readPending()["missing-shutdown-id"], undefined);
    assert.equal(existsSync(fixture.log), false);
    assert.equal(stderr, "");
    assert.deepEqual(notices, []);
  }));

test("inaccessible shutdown-source lookup retains pending and reports sanitized status without rclone", () =>
  withFixture(async (fixture) =>
    {
      const file = seedLive("b_inaccessible_shutdown.jsonl", "inaccessible-shutdown-id");
      const original = readFileSync(file);
      setPending("inaccessible-shutdown-id", {
        path: file,
        cwd: CWD,
        requestedAt: "2025-01-01T00:00:00.000Z",
      });
      const plugin = pluginHarness();
      const { ctx, notices } = makeContext(file, "inaccessible-shutdown-id", { hasUI: true });
      const mutableFs = fs as unknown as { lstatSync: typeof fs.lstatSync };
      const originalLstat = fs.lstatSync;
      mutableFs.lstatSync = ((path: fs.PathLike, ...args: unknown[]) => {
        if (String(path) === file) {
          const error = new Error(
            `EACCES: permission denied, lstat '${file}', token=FAKE_LOOKUP_SECRET_12345`,
          ) as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        }
        return (originalLstat as Function)(path, ...args);
      }) as typeof fs.lstatSync;
      syncBuiltinESMExports();
      let stderr = "";
      try {
        stderr = await captureStderr(async () => {
          await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
        });
      } finally {
        mutableFs.lstatSync = originalLstat;
        syncBuiltinESMExports();
      }
      assert.match(stderr, /Cannot verify pending session source/i);
      assert.match(stderr, /local source status unconfirmed/i);
      assert.match(stderr, /pending marker retained/i);
      assert.match(stderr, /no transfers attempted/i);
      assert.match(stderr, /EACCES/);
      assert.doesNotMatch(stderr, /FAKE_LOOKUP_SECRET_12345/);
      assert.ok(stderr.includes(file));
      assert.deepEqual(readFileSync(file), original);
      assert.ok(readPending()["inaccessible-shutdown-id"]);
      assert.deepEqual(notices, []);
      assert.equal(existsSync(fixture.log), false);
    }),
  );

test("cross-device archive failure at quit reports rclone guidance on stderr even when hasUI is true", () =>
  withFixture(async () => {
    const archiveDir = join(process.env.PI_CODING_AGENT_DIR!, "custom-archive");
    mkdirSync(archiveDir, { recursive: true });
    process.env.PI_SESSIONS_ARCHIVE_DIR = archiveDir;
    const file = seedLive("a_cross_device.jsonl", "cross-device-id");
    const original = readFileSync(file);
    setPending("cross-device-id", {
      path: file,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "cross-device-id", { hasUI: true });
    const originalRename = fs.renameSync;
    fs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
      if (String(source) === file) {
        const error = new Error("simulated EXDEV") as NodeJS.ErrnoException;
        error.code = "EXDEV";
        throw error;
      }
      return originalRename(source, target);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      const stderr = await captureStderr(async () => {
        await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
      });
      assert.match(stderr, /archive failed/i);
      assert.match(stderr, /rclone:\/\//i);
      assert.match(stderr, /cross-device|EXDEV/i);
      assert.deepEqual(readFileSync(file), original);
      assert.ok(readPending()["cross-device-id"]);
      assert.deepEqual(notices, []);
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
    }
  }));

test("unrelated archive failure at quit keeps the UI notice and does not add an rclone hint", () =>
  withFixture(async () => {
    const archiveDir = join(process.env.PI_CODING_AGENT_DIR!, "custom-archive");
    mkdirSync(archiveDir, { recursive: true });
    process.env.PI_SESSIONS_ARCHIVE_DIR = archiveDir;
    const file = seedLive("b_unrelated_failure.jsonl", "unrelated-failure-id");
    const original = readFileSync(file);
    setPending("unrelated-failure-id", {
      path: file,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "unrelated-failure-id", { hasUI: true });
    const originalRename = fs.renameSync;
    fs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
      if (String(source) === file) throw new Error("simulated permission failure");
      return originalRename(source, target);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      const stderr = await captureStderr(async () => {
        await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
      });
      assert.equal(stderr, "");
      assert.ok(notices.some((message) => /archive failed/i.test(message)));
      assert.ok(notices.every((message) => !/rclone:\/\//i.test(message)));
      assert.deepEqual(readFileSync(file), original);
      assert.ok(readPending()["unrelated-failure-id"]);
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
    }
  }));

test("/archive command defers and shutdown awaits the remote upload", (t) =>
  withFixture(async (fixture) => {
    const body = sessionText("cmd-id", ["command archive title"]);
    const file = seedLive("a_cmd.jsonl", "cmd-id", ["command archive title"]);
    const layout = layoutFor("a_cmd.jsonl");
    assert.deepEqual(readPending(), {});
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "cmd-id");
    await plugin.commands.get("archive")!.handler("", ctx);
    assert.ok(readPending()["cmd-id"]);
    assert.ok(
      notices.some((message) => message.includes("archived when it closes")),
    );
    let scans = 0;
    t.after(
      setReadProbe((event) => {
        if (event.kind === "scan" && event.path === file) scans++;
      }),
    );
    await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.equal(scans, 1);
    assert.deepEqual(readPending(), {});
    assert.equal(existsSync(file), false);
    const remoteBody = remoteLocal(fixture, layout.jsonlPath);
    assert.equal(existsSync(remoteBody), true);
    assert.equal(readFileSync(remoteBody, "utf8"), body);
    assert.equal(existsSync(remoteLocal(fixture, layout.summaryPath)), true);
  }));

test("archive_session tool reports a rejected invalid configuration rather than success", () =>
  withFixture(async () => {
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://invalid/../directory";
    const file = seedLive("b_invalid_tool.jsonl", "invalid-tool-id");
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "invalid-tool-id");
    const result = await plugin.tools.get("archive_session")!.execute(
      "call-invalid",
      {},
      undefined,
      () => {},
      ctx,
    );
    assert.match(result.content[0].text, /not scheduled/i);
    assert.doesNotMatch(result.content[0].text, /will be archived/i);
    assert.ok(notices.some((message) => /invalid archive configuration/i.test(message)));
    assert.deepEqual(readPending(), {});
  }));

test("archive_session tool defers and shutdown archives to the configured remote", () =>
  withFixture(async (fixture) => {
    const body = sessionText("tool-id", ["tool archive title"]);
    const file = seedLive("b_tool.jsonl", "tool-id", ["tool archive title"]);
    const layout = layoutFor("b_tool.jsonl");
    const plugin = pluginHarness();
    const { ctx } = makeContext(file, "tool-id");
    const result = await plugin.tools.get("archive_session")!.execute(
      "call-1",
      {},
      undefined,
      () => {},
      ctx,
    );
    assert.match(result.content[0].text, /archived when it closes/);
    assert.ok(readPending()["tool-id"]);
    await plugin.handlers.get("session_shutdown")!({ reason: "new" }, ctx);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(remoteLocal(fixture, layout.jsonlPath)), true);
    assert.equal(readFileSync(remoteLocal(fixture, layout.jsonlPath), "utf8"), body);
    assert.ok(!readPending()["tool-id"]);
  }));

test("current picker Ctrl+A defers without remote requests and shutdown uses the then-current archive location", () =>
  withFixture(async (fixture) => {
    const body = sessionText("picker-id", ["current picker title"]);
    const file = seedLive("c_picker.jsonl", "picker-id", ["current picker title"]);
    const originalLayout = layoutFor("c_picker.jsonl");
    const run = await runCurrentPicker(file, "picker-id", "current picker title");
    assert.ok(
      run.notices.some((message) =>
        message.includes("Session will be archived when it closes"),
      ),
      JSON.stringify(run.notices),
    );
    assert.ok(readPending()["picker-id"]);
    assert.equal(existsSync(fixture.log), false, "current-row confirmation must not contact rclone");
    const currentLocation = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "pi-sessions-at-shutdown",
      target: "nas:pi-sessions-at-shutdown",
    };
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/pi-sessions-at-shutdown";
    const layout = layoutFor("c_picker.jsonl", currentLocation);
    const plugin = pluginHarness();
    const { ctx } = makeContext(file, "picker-id");
    await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(remoteLocal(fixture, layout.jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, originalLayout.jsonlPath)), false);
    assert.equal(readFileSync(remoteLocal(fixture, layout.jsonlPath), "utf8"), body);
    assert.ok(!readPending()["picker-id"]);
  }));

test("shutdown archives the execution-time subtree and protects targetSessionFile", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_parent.jsonl", "parent-id", ["parent title"]);
    const parentCompanion = seedCompanion(parent, "a_parent/note.txt", "parent note\n");
    const protectedChild = seedLive("c_protected.jsonl", "protected-id", ["protected title"], parent);
    const protectedGrandchild = seedLive(
      "d_protected_grandchild.jsonl",
      "protected-grandchild-id",
      ["protected grandchild title"],
      protectedChild,
    );
    const protectedBytes = readFileSync(protectedChild);
    const grandchildBytes = readFileSync(protectedGrandchild);
    const parentBody = readFileSync(parent);
    setPending("parent-id", {
      path: parent,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    const added = seedLive("e_added.jsonl", "added-id", ["added title"], parent);
    const addedCompanion = seedCompanion(added, "e_added/note.txt", "added note\n");
    const addedBody = readFileSync(added);
    const addedChild = seedLive("f_added_child.jsonl", "added-child-id", ["added child title"], added);
    const addedChildBody = readFileSync(addedChild);
    assert.ok(readPending()["parent-id"]);
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(parent, "parent-id");
    await plugin.handlers.get("session_shutdown")!(
      { reason: "new", targetSessionFile: protectedChild },
      ctx,
    );
    assert.equal(existsSync(parent), false, JSON.stringify(notices));
    assert.equal(existsSync(parentCompanion), false);
    assert.equal(existsSync(added), false, JSON.stringify(notices));
    assert.equal(existsSync(addedCompanion), false);
    assert.equal(existsSync(addedChild), false);
    assert.equal(existsSync(protectedChild), true);
    assert.deepEqual(readFileSync(protectedChild), protectedBytes);
    assert.equal(existsSync(protectedGrandchild), true);
    assert.deepEqual(readFileSync(protectedGrandchild), grandchildBytes);
    assert.ok(!readPending()["parent-id"]);
    for (const [filename, body] of [
      ["a_parent.jsonl", parentBody],
      ["e_added.jsonl", addedBody],
      ["f_added_child.jsonl", addedChildBody],
    ] as const) {
      const layout = layoutFor(filename);
      const remoteBody = remoteLocal(fixture, layout.jsonlPath);
      assert.equal(existsSync(remoteBody), true, filename);
      assert.equal(existsSync(remoteLocal(fixture, layout.summaryPath)), true);
      assert.deepEqual(readFileSync(remoteBody), body);
    }
    assert.equal(
      existsSync(remoteLocal(fixture, layoutFor("c_protected.jsonl").jsonlPath)),
      false,
    );
    assert.equal(
      existsSync(remoteLocal(fixture, layoutFor("d_protected_grandchild.jsonl").jsonlPath)),
      false,
    );
  }));

test("shutdown excludes an ambiguous child through the logical symlink slug while transferring by physical slug", () =>
  withFixture(async (fixture) => {
    const physicalSlug = "physical-shutdown-alias";
    const logicalDir = join(sessionsRoot(), SLUG);
    mkdirSync(join(sessionsRoot(), physicalSlug), { recursive: true });
    fs.symlinkSync(join(sessionsRoot(), physicalSlug), logicalDir, "dir");
    const parentFilename = "a_shutdown_alias_parent.jsonl";
    const parent = seedLive(parentFilename, "shutdown-alias-parent", ["parent"]);
    const child = seedLive(
      "b_shutdown_alias_child.jsonl",
      "shutdown-alias-child",
      ["child"],
      `/other/agent/sessions/${SLUG}/${parentFilename}`,
    );
    const companion = seedCompanion(child, "b_shutdown_alias_child/notes.txt", "keep\n");
    const body = sessionText("remote-alias-collision", ["remote collision"]);
    const aliasLayout = remoteSessionLayout(LOCATION, {
      slug: SLUG,
      filename: parentFilename,
    });
    mkdirSync(dirname(remoteLocal(fixture, aliasLayout.jsonlPath)), { recursive: true });
    writeFileSync(remoteLocal(fixture, aliasLayout.jsonlPath), body);
    const summary: RemoteSummary = {
      version: REMOTE_SUMMARY_VERSION,
      id: "remote-alias-collision",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: CWD,
      parentPresent: false,
      parentSessionPath: null,
      firstEntryId: "m1",
      firstMessage: "remote collision",
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:01.000Z",
      archivedAt: "2025-02-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: aliasLayout.jsonlRelative, size: Buffer.byteLength(body) },
      companions: [],
    };
    writeFileSync(
      remoteLocal(fixture, aliasLayout.summaryPath),
      serializeRemoteSummary(summary),
    );
    const childBytes = readFileSync(child);
    setPending("shutdown-alias-parent", {
      path: parent,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    const physicalLayout = remoteSessionLayout(LOCATION, {
      slug: physicalSlug,
      filename: parentFilename,
    });
    const plugin = pluginHarness();
    const { ctx } = makeContext(parent, "shutdown-alias-parent");
    await plugin.handlers.get("session_shutdown")!({ reason: "new" }, ctx);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), true);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.equal(existsSync(companion), true);
    assert.equal(existsSync(remoteLocal(fixture, physicalLayout.jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, aliasLayout.jsonlPath)), true);
    assert.equal(readPending()["shutdown-alias-parent"], undefined);
  }));

test("remote relationship listing failure preserves source and pending and reports sanitized unknown remote status", () =>
  withFixture(async (fixture) => {
    const body = sessionText("relationship-failure-id", ["relationship failure title"]);
    const file = seedLive("a_relationship_failure.jsonl", "relationship-failure-id", ["relationship failure title"]);
    setPending("relationship-failure-id", {
      path: file,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    process.env.FAKE_RCLONE_FAIL_COMMAND = "lsjson";
    process.env.FAKE_RCLONE_FAIL_STDERR =
      "cannot reach WebDAV: connection refused password=relationship_secret";
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "relationship-failure-id", { hasUI: true });
    const stderr = await captureStderr(async () => {
      await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    });
    assert.match(stderr, /Remote archive relationship preflight failed/i);
    assert.match(stderr, /remote status unavailable/i);
    assert.match(stderr, /source retained/i);
    assert.match(stderr, /pending marker retained/i);
    assert.match(stderr, /no transfers attempted/i);
    assert.match(stderr, /connection refused/i);
    assert.match(stderr, /password=\*+/i);
    assert.doesNotMatch(stderr, /relationship_secret/);
    assert.ok(stderr.includes(file));
    assert.deepEqual(readFileSync(file, "utf8"), body);
    assert.ok(readPending()["relationship-failure-id"]);
    assert.deepEqual(notices, []);
    const commands = readFileSync(fixture.log, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { command: string }).command);
    assert.ok(commands.length > 0);
    assert.ok(commands.every((command) => command === "lsjson"), commands.join(","));
  }));

test("shutdown target preflight reports one sanitized failure and both paths", () =>
  withFixture(async () => {
    const file = seedLive("a_stat.jsonl", "stat-id", ["stat title"]);
    setPending("stat-id", {
      path: file,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    process.env.FAKE_RCLONE_FAIL_COMMAND = "lsjson";
    process.env.FAKE_RCLONE_FAIL_MATCH = "--stat";
    process.env.FAKE_RCLONE_FAIL_STDERR =
      "authentication failed: 401 Unauthorized password=hunter2";
    const plugin = pluginHarness();
    const { ctx } = makeContext(file, "stat-id", { hasUI: true });
    const stderr = await captureStderr(async () => {
      await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    });
    assert.equal(stderr.match(/completed 0 sessions/g)?.length, 1, stderr);
    assert.ok(stderr.includes(file), stderr);
    assert.ok(stderr.includes(layoutFor("a_stat.jsonl").jsonlPath), stderr);
    assert.match(stderr, /no transfers or cleanup attempted/i);
    assert.match(stderr, /authentication failed/i);
    assert.doesNotMatch(stderr, /hunter2/);
    assert.ok(readPending()["stat-id"]);
    assert.ok(existsSync(file));
  }));

test("failed remote shutdown retains source and pending, reports sanitized stderr, then a different destination succeeds", () =>
  withFixture(async (fixture) => {
    const body = sessionText("retry-id", ["retry title"]);
    const file = seedLive("a_retry.jsonl", "retry-id", ["retry title"]);
    setPending("retry-id", {
      path: file,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/pi-sessions-old";
    process.env.FAKE_RCLONE_FAIL_COMMAND = "copyto";
    process.env.FAKE_RCLONE_FAIL_MATCH = "a_retry.jsonl";
    process.env.FAKE_RCLONE_FAIL_STDERR =
      "authentication failed: 401 Unauthorized token=FAKE_AUTH_TOKEN_12345 password=hunter2";
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(file, "retry-id", { hasUI: true });
    const failedStderr = await captureStderr(async () => {
      const promise = plugin.handlers.get("session_shutdown")!(
        { reason: "quit" },
        ctx,
      );
      assert.ok(promise && typeof promise.then === "function");
      await promise;
    });
    assert.equal(existsSync(file), true);
    assert.equal(readFileSync(file, "utf8"), body);
    assert.ok(readPending()["retry-id"]);
    assert.match(failedStderr, /Archive failed/);
    assert.doesNotMatch(failedStderr, /FAKE_AUTH_TOKEN_12345|hunter2/);
    assert.match(failedStderr, /token=\*{3}/);
    assert.deepEqual(notices, []);

    delete process.env.FAKE_RCLONE_FAIL_COMMAND;
    delete process.env.FAKE_RCLONE_FAIL_MATCH;
    delete process.env.FAKE_RCLONE_FAIL_STDERR;
    const nextLocation = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "pi-sessions-next",
      target: "nas:pi-sessions-next",
    };
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/pi-sessions-next";
    plugin.handlers.get("session_start")!({ reason: "startup" }, ctx);
    assert.ok(readPending()["retry-id"]);
    await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.equal(existsSync(file), false);
    assert.equal(readPending()["retry-id"], undefined);
    const nextLayout = layoutFor("a_retry.jsonl", nextLocation);
    const nextBody = remoteLocal(fixture, nextLayout.jsonlPath);
    assert.equal(existsSync(nextBody), true);
    assert.equal(readFileSync(nextBody, "utf8"), body);
  }));

test("shutdown awaits a slow remote upload before clearing source and pending", () =>
  withFixture(async (fixture) => {
    const body = sessionText("await-id", ["await title"]);
    const file = seedLive("a_await.jsonl", "await-id", ["await title"]);
    const layout = layoutFor("a_await.jsonl");
    setPending("await-id", {
      path: file,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    process.env.FAKE_RCLONE_SLEEP_COMMAND = "copyto";
    process.env.FAKE_RCLONE_SLEEP_MATCH = layout.jsonlPath;
    process.env.FAKE_RCLONE_SLEEP_MS = "300";
    const plugin = pluginHarness();
    const { ctx } = makeContext(file, "await-id", { hasUI: false });
    const promise = plugin.handlers.get("session_shutdown")!(
      { reason: "quit" },
      ctx,
    );
    assert.ok(promise && typeof promise.then === "function");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(existsSync(file), true);
    assert.ok(readPending()["await-id"]);
    await promise;
    assert.equal(existsSync(file), false);
    assert.equal(readPending()["await-id"], undefined);
    assert.equal(readFileSync(remoteLocal(fixture, layout.jsonlPath), "utf8"), body);
  }));

test("shutdown reports completed and not-attempted paths when pending cleanup fails", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_pending_parent.jsonl", "pending-parent-id", ["pending parent"]);
    const child = seedLive("b_pending_child.jsonl", "pending-child-id", ["pending child"], parent);
    const grandchild = seedLive("c_pending_grandchild.jsonl", "pending-grandchild-id", ["pending grandchild"], child);
    setPending("pending-parent-id", {
      path: parent,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const write = fs.writeFileSync;
    fs.writeFileSync = ((path: import("node:fs").PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(path).endsWith("pi-sessions-state.json.tmp"))
        throw new Error("pending bookkeeping denied");
      return (write as Function)(path, ...args);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    const plugin = pluginHarness();
    const { ctx } = makeContext(parent, "pending-parent-id", { hasUI: true });
    let output = "";
    try {
      output = await captureStderr(async () => {
        await plugin.handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
      });
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
    }
    assert.match(output, /Archive bookkeeping failed/);
    assert.match(output, /Completed 1 session: .*a_pending_parent\.jsonl/);
    assert.match(output, /pending archive marker not cleared/i);
    assert.ok(output.includes(child));
    assert.ok(output.includes(grandchild));
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), true);
    assert.equal(existsSync(grandchild), true);
    assert.ok(readPending()["pending-parent-id"]);
    assert.equal(existsSync(remoteLocal(fixture, layoutFor("a_pending_parent.jsonl").jsonlPath)), true);
  }));

test("shutdown reports pinned remote destinations when a changed child fails before its transfer", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_preflight_parent.jsonl", "preflight-parent-id", ["preflight parent"]);
    const child = seedLive("b_preflight_child.jsonl", "preflight-child-id", ["preflight child"], parent);
    const childBefore = readFileSync(child);
    const changedChild = `${childBefore.toString()}\n# changed during parent upload\n`;
    setPending("preflight-parent-id", {
      path: parent,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/pi-sessions-child-preflight";
    const location = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "pi-sessions-child-preflight",
      target: "nas:pi-sessions-child-preflight",
    };
    const parentLayout = remoteSessionLayout(location, {
      slug: SLUG,
      filename: "a_preflight_parent.jsonl",
    });
    const childLayout = remoteSessionLayout(location, {
      slug: SLUG,
      filename: "b_preflight_child.jsonl",
    });
    process.env.FAKE_RCLONE_HOOK_COMMAND = "copyto";
    process.env.FAKE_RCLONE_HOOK_MATCH = parentLayout.jsonlPath;
    process.env.FAKE_RCLONE_HOOK_ACTION = "append";
    process.env.FAKE_RCLONE_HOOK_TARGET = child;
    process.env.FAKE_RCLONE_HOOK_CONTENT = "\n# changed during parent upload\n";
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(parent, "preflight-parent-id", { hasUI: true });
    await plugin.handlers.get("session_shutdown")!({ reason: "new" }, ctx);
    delete process.env.FAKE_RCLONE_HOOK_COMMAND;
    delete process.env.FAKE_RCLONE_HOOK_MATCH;
    delete process.env.FAKE_RCLONE_HOOK_ACTION;
    delete process.env.FAKE_RCLONE_HOOK_TARGET;
    delete process.env.FAKE_RCLONE_HOOK_CONTENT;

    const notice = notices.find((message) => /remote destination status unconfirmed/i.test(message));
    assert.ok(notice, JSON.stringify(notices));
    assert.match(notice, /Archive failed after partial changes/);
    assert.match(notice, /Completed 1 session/);
    assert.ok(notice.includes(parent));
    assert.ok(notice.includes(child));
    assert.ok(notice.includes(childLayout.jsonlPath));
    assert.ok(notice.includes(childLayout.summaryPath));
    assert.ok(notice.includes(`local source retained: ${child}`));
    assert.match(notice, /no transfer or cleanup attempted for this session/i);
    assert.doesNotMatch(notice, /FAKE_AUTH_TOKEN_12345|hunter2/);
    assert.equal(existsSync(parent), false);
    assert.deepEqual(readFileSync(child), Buffer.from(changedChild));
    assert.equal(readPending()["preflight-parent-id"], undefined);
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.summaryPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.jsonlPath)), false);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.summaryPath)), false);
    const invocations = readFileSync(fixture.log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { command: string; args: string[] });
    assert.ok(invocations.some((entry) => entry.command === "copyto" && entry.args.includes(parentLayout.jsonlPath)));
    assert.ok(!invocations.some((entry) => entry.command === "copyto" && entry.args.includes(childLayout.jsonlPath)));
    assert.ok(!invocations.some((entry) => entry.command === "deletefile"));
  }));

test("shutdown child deletion during parent upload reports unconfirmed local status without claiming retention", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_shutdown_delete_parent.jsonl", "shutdown-delete-parent", ["shutdown delete parent"]);
    const child = seedLive("b_shutdown_delete_child.jsonl", "shutdown-delete-child", ["shutdown delete child"], parent);
    const parentLayout = remoteSessionLayout(LOCATION, { slug: SLUG, filename: "a_shutdown_delete_parent.jsonl" });
    const childLayout = remoteSessionLayout(LOCATION, { slug: SLUG, filename: "b_shutdown_delete_child.jsonl" });
    setPending("shutdown-delete-parent", {
      path: parent,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    process.env.FAKE_RCLONE_HOOK_COMMAND = "copyto";
    process.env.FAKE_RCLONE_HOOK_MATCH = parentLayout.jsonlPath;
    process.env.FAKE_RCLONE_HOOK_ACTION = "delete";
    process.env.FAKE_RCLONE_HOOK_TARGET = child;
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(parent, "shutdown-delete-parent", { hasUI: true });
    await plugin.handlers.get("session_shutdown")!({ reason: "new" }, ctx);
    delete process.env.FAKE_RCLONE_HOOK_COMMAND;
    delete process.env.FAKE_RCLONE_HOOK_MATCH;
    delete process.env.FAKE_RCLONE_HOOK_ACTION;
    delete process.env.FAKE_RCLONE_HOOK_TARGET;
    const notice = notices.find((message) => /remote destination status unconfirmed/i.test(message));
    assert.ok(notice, JSON.stringify(notices));
    assert.match(notice, /Archive failed after partial changes/);
    assert.match(notice, /Completed 1 session/);
    assert.ok(notice.includes(parent));
    assert.ok(notice.includes(child));
    assert.ok(notice.includes(childLayout.jsonlPath));
    assert.ok(notice.includes(childLayout.summaryPath));
    assert.match(notice, /local source status unconfirmed/);
    assert.doesNotMatch(notice, /local source (?:retained|missing): .*b_shutdown_delete_child/);
    assert.match(notice, /no transfer or cleanup attempted for this session/i);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), false);
    assert.equal(readPending()["shutdown-delete-parent"], undefined);
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.summaryPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.jsonlPath)), false);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.summaryPath)), false);
    const invocations = readFileSync(fixture.log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { command: string; args: string[] });
    assert.ok(invocations.some((entry) => entry.command === "copyto" && entry.args.includes(parentLayout.jsonlPath)));
    assert.ok(!invocations.some((entry) => entry.command === "copyto" && entry.args.includes(childLayout.jsonlPath)));
    assert.ok(!invocations.some((entry) => entry.command === "deletefile"));
  }));

test("shutdown reports actual moved sessions when a later descendant upload fails", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_partial.jsonl", "partial-id", ["partial root title"]);
    const child = seedLive("b_partial_child.jsonl", "partial-child-id", ["partial child title"], parent);
    const childBody = readFileSync(child);
    const grandchild = seedLive(
      "c_unattempted_grandchild.jsonl",
      "partial-grandchild-id",
      ["grandchild title"],
      child,
    );
    const grandchildBody = readFileSync(grandchild);
    setPending("partial-id", {
      path: parent,
      cwd: CWD,
      requestedAt: "2025-01-01T00:00:00.000Z",
    });
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/pi-sessions-partial";
    process.env.FAKE_RCLONE_FAIL_COMMAND = "copyto";
    process.env.FAKE_RCLONE_FAIL_MATCH = "b_partial_child.jsonl";
    process.env.FAKE_RCLONE_FAIL_STDERR = "upload failed password=hunter2";
    const plugin = pluginHarness();
    const { ctx, notices } = makeContext(parent, "partial-id", { hasUI: true });
    const failed = await captureStderr(async () => {
      await plugin.handlers.get("session_shutdown")!({ reason: "new" }, ctx);
    });
    assert.equal(failed, "");
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), true);
    assert.deepEqual(readFileSync(child), childBody);
    assert.equal(existsSync(grandchild), true);
    assert.deepEqual(readFileSync(grandchild), grandchildBody);
    assert.equal(readPending()["partial-id"], undefined);
    assert.ok(
      notices.some(
        (message) =>
          message.includes("Archive failed after partial changes") &&
          message.includes("Completed 1 session") &&
          message.includes(child) &&
          message.includes(`Not attempted (1): ${grandchild}`),
      ),
      JSON.stringify(notices),
    );
    assert.ok(
      notices.every((message) => !/hunter2/.test(message)),
      JSON.stringify(notices),
    );
    assert.ok(
      notices.every((message) => !/remote destination status unconfirmed/i.test(message)),
      `later upload-phase failures must keep their transfer report without preflight status: ${JSON.stringify(notices)}`,
    );
    const partialLocation = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "pi-sessions-partial",
      target: "nas:pi-sessions-partial",
    };
    assert.equal(
      existsSync(remoteLocal(fixture, layoutFor("a_partial.jsonl", partialLocation).jsonlPath)),
      true,
    );
    assert.equal(
      existsSync(remoteLocal(fixture, layoutFor("b_partial_child.jsonl", partialLocation).jsonlPath)),
      false,
    );
    assert.equal(
      existsSync(remoteLocal(fixture, layoutFor("c_unattempted_grandchild.jsonl", partialLocation).jsonlPath)),
      false,
    );
  }));

import { archivePendingSession } from "../../src/fork/remote-shutdown.ts";
import { withLiveHandoff } from "../../src/fork/storage/handoff.ts";
import { MemoryStore } from "./memory-backend.ts";

test("M17: pending request retries against the execution-time library and subtree", () =>
  withFixture(async () => {
    const parent = seedLive("a_parent.jsonl", "parent");
    const { ctx, notices } = makeContext(parent, "parent");
    setPending("parent", { path: parent, cwd: CWD, requestedAt: new Date().toISOString() });
    const first = new MemoryStore("first");
    first.checkTarget = async () => { throw new Error("target unavailable"); };
    let store = first;
    const run = () => archivePendingSession({} as ExtensionAPI, { reason: "new", type: "session_shutdown" }, ctx, "parent", parent, () => withLiveHandoff(store));
    await run();
    assert.match(notices.join(" "), /target unavailable/);
    assert.ok(readPending().parent && existsSync(parent));
    store = new MemoryStore("next");
    const child = seedLive("b_child.jsonl", "child", ["new"], parent);
    await run();
    assert.equal(readPending().parent, undefined, notices.join(" "));
    assert.ok(!existsSync(parent) && !existsSync(child));
    assert.equal((await first.findParentCandidates([parent, child])).length, 0);
    assert.equal((await store.findParentCandidates([parent, child])).length, 2);
  }));

test('M15/M17: shutdown reports published target, retained source and unattempted child after cleanup failure',()=>withFixture(async()=>{
 const parent=seedLive('a_parent.jsonl','parent');const child=seedLive('b_child.jsonl','child',['new'],parent);const target=seedLive('c_target.jsonl','target');const {ctx,notices}=makeContext(parent,'parent');
 setPending('parent',{path:parent,cwd:CWD,requestedAt:new Date().toISOString()});const store=new MemoryStore('selected');const publish=store.publish.bind(store);
 store.publish=async(...args)=>{const entry=await publish(...args);fs.appendFileSync(parent,'\n');return entry;};
 process.env.PI_SESSIONS_ARCHIVE_DIR='bad-relative';
 await archivePendingSession({} as ExtensionAPI,{reason:'new',type:'session_shutdown',targetSessionFile:target},ctx,'parent',parent,()=>withLiveHandoff(store));
 assert.match(notices.join(' '),/Partial session: .*parent.*stage: cleanup.*published target: .*selected.*residuals: .*parent.*pending marker retained.*Not attempted.*child/);
 assert.ok(readPending().parent&&existsSync(parent)&&existsSync(child)&&existsSync(target));assert.equal((await store.findParentCandidates([parent,child])).length,1);
}));

test('M15/M17: shutdown reports the published remote summary when source cleanup is refused', () =>
  withFixture(async (fixture) => {
    const parent = seedLive('a_partial.jsonl', 'partial', ['parent']);
    const child = seedLive('b_later.jsonl', 'later', ['child'], parent);
    setPending('partial', {path: parent, cwd: CWD, requestedAt: new Date().toISOString()});
    const layout = layoutFor('a_partial.jsonl');
    process.env.FAKE_RCLONE_HOOK_COMMAND = 'copyto';
    process.env.FAKE_RCLONE_HOOK_MATCH = layout.summaryPath;
    process.env.FAKE_RCLONE_HOOK_ACTION = 'append';
    process.env.FAKE_RCLONE_HOOK_TARGET = parent;
    process.env.FAKE_RCLONE_HOOK_CONTENT = '\n';
    const {ctx, notices} = makeContext(parent, 'partial', {hasUI: true});
    await pluginHarness().handlers.get('session_shutdown')!({reason: 'new'}, ctx);
    const notice = notices.join(' ');
    assert.match(notice, /Partial session: .*stage: cleanup; published target:/);
    assert.ok(notice.includes(layout.summaryPath) && notice.includes(child), notice);
    assert.ok(existsSync(remoteLocal(fixture, layout.summaryPath)));
    assert.ok(existsSync(parent) && existsSync(child) && readPending().partial);
  }));
