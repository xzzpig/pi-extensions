import {fileSnapshot, observationFor, type RemoteSessionRef} from "../../src/fork/storage/file-snapshot.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { runSessions } from "../../src/commands.ts";
import { cwdDirName } from "../../src/paths.ts";
import { matchScore, parseQuery } from "../../src/search.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
function seed(file: string, id: string, tail: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: `title-${id}` } })}\n${JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: tail } })}\n`,
  );
}
function env(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "picker-full-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return fn(dir).finally(() => {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("real picker searches bodies only in Full and restores Title without a new search", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "secret middle phrase");
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0,
      bodyScans = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: {
              render(w: number): string[];
              handleInput(d: string): void;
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    bodyScans = events.filter(
                      (e) =>
                        e.kind === "scan" &&
                        e.requestId.startsWith("picker-text-"),
                    ).length;
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 2 &&
                    frame.includes("Text: Title") &&
                    !frame.includes("title-id")
                  ) {
                    stage = 3;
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3);
      assert.equal(bodyScans, 1);
      assert.equal(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length,
        1,
      );
    } finally {
      stop();
    }
  }));

test("real picker refuses Full explicitly when fd-path capability is unavailable", async () =>
  env(async (dir) => {
    const { setHostCapabilities } = await import(
      "../../src/fork/host-capabilities.ts"
    );
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "hidden");
    let restore = () => {},
      attempted = false;
    const notices: string[] = [],
      events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          k === "tui.select.cancel" && d === "\u001b",
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: {
              render(w: number): string[];
              handleInput(d: string): void;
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
                    frame.includes("title-id")
                  ) {
                    attempted = true;
                    restore = setHostCapabilities({ jsonl: false });
                    picker.handleInput("\u0006");
                    setTimeout(() => picker.handleInput("\u001b"), 20);
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(attempted, true);
      assert.ok(
        notices.some((m) => m.includes("Full-text search unavailable")),
      );
      assert.equal(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length,
        0,
      );
    } finally {
      restore();
      stop();
    }
  }));

test("closing Full releases its body projection and restores title even without changing search", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "hidden body");
    let stage = 0,
      fullInfo: unknown,
      titleInfo: unknown,
      restored = "";
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any;
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n"),
                    record = picker.props.state.records[0];
                  if (stage === 0 && !frame.includes("Loading") && record) {
                    stage = 1;
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    record?.info.allMessagesText.includes("hidden body")
                  ) {
                    stage = 2;
                    fullInfo = record.info;
                    picker.handleInput("\u000f");
                  } else if (stage === 2 && frame.includes("Text: Title")) {
                    stage = 3;
                    titleInfo = record.info;
                    restored = record.info.allMessagesText;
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
    };
    await runSessions({} as never, ctx as never, "");
    assert.equal(stage, 3);
    assert.notEqual(fullInfo, titleInfo);
    assert.equal(restored, "title-id");
  }));

test("Full publishes early matches and enrolls later catalog batches", async () =>
  env(async (dir) => {
    const { SessionCatalog } = await import(
        "../../src/fork/session-catalog.ts"
      ),
      original = SessionCatalog.prototype.load;
    const base = join(dir, "sessions", cwdDirName("/project"));
    for (let i = 0; i < 40; i++)
      seed(
        join(base, `${String(i).padStart(2, "0")}.jsonl`),
        `id${i}`,
        `needle body ${i}`,
      );
    let releases!: () => void;
    const gate = new Promise<void>((r) => (releases = r));
    let catalogReads = 0;
    SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
      return original.call(this, scope, cwd, {
        ...options,
        readBlock: async (read) => {
          const n = await read();
          catalogReads++;
          if (catalogReads > 64) await gate;
          return n;
        },
      });
    };
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0,
      early = false,
      final = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (stage === 0 && frame.includes("32/40")) {
                    stage = 1;
                    picker.handleInput("needle");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    early = frame.includes("32/40");
                    stage = 2;
                    releases();
                  } else if (
                    stage === 2 &&
                    !frame.includes("Loading") &&
                    events.filter(
                      (e) =>
                        e.kind === "scan" &&
                        e.requestId.startsWith("picker-text-"),
                    ).length === 40
                  ) {
                    final = true;
                    stage = 3;
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => {
              releases();
              picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(early, true);
      assert.equal(final, true);
      assert.equal(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length,
        40,
      );
    } finally {
      releases();
      stop();
      SessionCatalog.prototype.load = original;
    }
  }));

test("real Full refuses an alias retargeted after catalog publication and before open", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
    const root = join(dir, "sessions"),
      slug = cwdDirName("/project"),
      base = join(root, slug),
      alias = join(base, "alias.jsonl"),
      a = join(root, "A", "x.jsonl"),
      b = join(root, "B", "x.jsonl");
    seed(a, "id", "oldonly");
    seed(b, "id", "newonly");
    const fixed = new Date("2024-01-01");
    fs.utimesSync(a, fixed, fixed);
    fs.utimesSync(b, fixed, fixed);
    mkdirSync(base, { recursive: true });
    fs.symlinkSync(a, alias);
    let changed = false,
      stage = 0;
    const events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    const stopGuard = setGuardProbe((e) => {
      if (!changed && e.kind === "full-text-before-open" && e.path === alias) {
        changed = true;
        fs.unlinkSync(alias);
        fs.symlinkSync(b, alias);
      }
    });
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("newonly");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    changed &&
                    frame.includes("Text: Full")
                  ) {
                    stage = 2;
                    assert.equal(frame.includes("title-id"), false);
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(
        events.filter(
          (e) =>
            e.path === alias &&
            e.kind === "readStart" &&
            e.requestId.startsWith("picker-text-"),
        ).length,
        0,
      );
      assert.equal(
        events.filter((e) => e.path === b && e.kind === "readStart").length,
        0,
      );
    } finally {
      stopGuard();
      stopRead();
    }
  }));

test("real Full rejects a physical target replaced by a FIFO before open", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { spawnSync } = await import("node:child_process"),
      { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "hidden text");
    let swapped = false,
      stage = 0;
    const events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    const stopGuard = setGuardProbe((e) => {
      if (!swapped && e.kind === "full-text-before-open" && e.path === file) {
        swapped = true;
        fs.renameSync(file, `${file}.saved`);
        assert.equal(spawnSync("mkfifo", [file]).status, 0);
      }
    });
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("hidden");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    swapped &&
                    frame.includes("Text: Full")
                  ) {
                    stage = 2;
                    assert.equal(frame.includes("title-id"), false);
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(
        events.filter(
          (e) =>
            e.path === file &&
            e.kind === "readStart" &&
            e.requestId.startsWith("picker-text-"),
        ).length,
        0,
      );
    } finally {
      stopGuard();
      stopRead();
    }
  }));

test("real Full rejects a directory moved to the excluded archive tree before open", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
    const source = join(dir, "sessions", cwdDirName("/project")),
      file = join(source, "x.jsonl"),
      moved = join(dir, "sessions-archive", "moved");
    seed(file, "id", "hidden text");
    mkdirSync(dirname(moved), { recursive: true });
    let swapped = false,
      stage = 0;
    const events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    const stopGuard = setGuardProbe((e) => {
      if (!swapped && e.kind === "full-text-before-open" && e.path === file) {
        swapped = true;
        fs.renameSync(source, moved);
        fs.symlinkSync(moved, source);
      }
    });
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("hidden");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    swapped &&
                    frame.includes("Text: Full")
                  ) {
                    stage = 2;
                    assert.equal(frame.includes("title-id"), false);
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(
        events.filter(
          (e) =>
            e.path === file &&
            e.kind === "readStart" &&
            e.requestId.startsWith("picker-text-"),
        ).length,
        0,
      );
    } finally {
      stopGuard();
      stopRead();
    }
  }));

test("clearing query aborts in-flight Full without aborting the concurrent catalog", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
      originalText = FullTextStore.prototype.scan,
      originalLoad = SessionCatalog.prototype.load;
    const base = join(dir, "sessions", cwdDirName("/project"));
    for (let i = 0; i < 40; i++)
      seed(
        join(base, `${String(i).padStart(2, "0")}.jsonl`),
        `id${i}`,
        "needle " + "x".repeat(150000),
      );
    let releaseCatalog!: () => void, releaseText!: () => void;
    const catalogGate = new Promise<void>((r) => (releaseCatalog = r)),
      textGate = new Promise<void>((r) => (releaseText = r));
    let reads = 0,
      loadSignal: AbortSignal | undefined,
      textSignal: AbortSignal | undefined,
      store: InstanceType<typeof FullTextStore> | undefined,
      picker: any,
      cleared = false,
      abortIndex = -1;
    SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
      loadSignal = options.signal;
      return originalLoad.call(this, scope, cwd, {
        ...options,
        readBlock: async (read) => {
          const n = await read();
          reads++;
          if (reads > 128) await catalogGate;
          return n;
        },
      });
    };
    FullTextStore.prototype.scan = function (record, options = {}) {
      store = this;
      textSignal = options.signal;
      return originalText.call(this, record, {
        ...options,
        readBlock: async (read) => {
          const n = await read();
          if (!cleared) {
            cleared = true;
            setTimeout(() => {
              for (let i = 0; i < 6; i++) picker.handleInput("\u007f");
              abortIndex = events.length;
              releaseText();
            }, 0);
          }
          await textGate;
          return n;
        },
      });
    };
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0,
      catalogAlive = false,
      bodyEmpty = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (stage === 0 && frame.includes("32/40")) {
                    stage = 1;
                    picker.handleInput("needle");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    cleared &&
                    frame.includes("Text: Title")
                  ) {
                    stage = 2;
                    catalogAlive =
                      loadSignal?.aborted === false &&
                      textSignal?.aborted === true;
                    bodyEmpty = store?.size === 0;
                    releaseCatalog();
                  } else if (stage === 2 && !frame.includes("Loading")) {
                    stage = 3;
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => {
              releaseCatalog();
              releaseText();
              picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3);
      assert.equal(catalogAlive, true);
      assert.equal(bodyEmpty, true);
      const starts = events.filter(
        (e) => e.kind === "readStart" && e.requestId.startsWith("picker-text-"),
      );
      const blocks = events.filter(
        (e) => e.kind === "readBlock" && e.requestId.startsWith("picker-text-"),
      );
      const scanIds = new Set(
        starts.flatMap((e) => (e.kind === "readStart" ? [e.scanId] : [])),
      );
      assert.ok(scanIds.size >= 2);
      assert.equal(starts.length, blocks.length);
      for (const scanId of scanIds)
        assert.ok(
          blocks.filter((e) => e.kind === "readBlock" && e.scanId === scanId)
            .length <= 1,
        );
      assert.ok(abortIndex >= 0);
      assert.equal(
        events
          .slice(abortIndex)
          .filter(
            (e) =>
              e.kind === "readStart" && e.requestId.startsWith("picker-text-"),
          ).length,
        0,
      );
    } finally {
      releaseCatalog();
      releaseText();
      stop();
      FullTextStore.prototype.scan = originalText;
      SessionCatalog.prototype.load = originalLoad;
    }
  }));

test("manually closing Full stops body reads but leaves catalog loading intact", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
      originalText = FullTextStore.prototype.scan,
      originalLoad = SessionCatalog.prototype.load;
    const base = join(dir, "sessions", cwdDirName("/project"));
    for (let i = 0; i < 40; i++)
      seed(
        join(base, `${String(i).padStart(2, "0")}.jsonl`),
        `id${i}`,
        "x".repeat(150000),
      );
    let releaseCatalog!: () => void, releaseText!: () => void;
    const catalogGate = new Promise<void>((r) => (releaseCatalog = r)),
      textGate = new Promise<void>((r) => (releaseText = r));
    let reads = 0,
      loadSignal: AbortSignal | undefined,
      textSignal: AbortSignal | undefined,
      picker: any,
      closedFull = false;
    const events: ProbeEvent[] = [];
    let abortIndex = -1;
    SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
      loadSignal = options.signal;
      return originalLoad.call(this, scope, cwd, {
        ...options,
        readBlock: async (read) => {
          const n = await read();
          if (++reads > 128) await catalogGate;
          return n;
        },
      });
    };
    FullTextStore.prototype.scan = function (record, options = {}) {
      textSignal = options.signal;
      return originalText.call(this, record, {
        ...options,
        readBlock: async (read) => {
          const n = await read();
          if (!closedFull) {
            closedFull = true;
            setTimeout(() => {
              picker.handleInput("\u000f");
              abortIndex = events.length;
              releaseText();
            }, 0);
          }
          await textGate;
          return n;
        },
      });
    };
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0,
      alive = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (stage === 0 && frame.includes("32/40")) {
                    stage = 1;
                    picker.handleInput("title");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    closedFull &&
                    frame.includes("Text: Title")
                  ) {
                    stage = 2;
                    alive =
                      loadSignal?.aborted === false &&
                      textSignal?.aborted === true;
                    releaseCatalog();
                  } else if (stage === 2 && !frame.includes("Loading")) {
                    stage = 3;
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => {
              releaseCatalog();
              releaseText();
              picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3);
      assert.equal(alive, true);
      assert.ok(abortIndex >= 0);
      assert.equal(
        events
          .slice(abortIndex)
          .filter(
            (e) =>
              e.kind === "readStart" && e.requestId.startsWith("picker-text-"),
          ).length,
        0,
      );
    } finally {
      releaseCatalog();
      releaseText();
      stop();
      FullTextStore.prototype.scan = originalText;
      SessionCatalog.prototype.load = originalLoad;
    }
  }));

test("switching scope aborts the old Full request and loads the new range", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      original = FullTextStore.prototype.scan,
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl"),
      other = join(dir, "sessions", "other", "y.jsonl");
    seed(file, "id", "secret " + "x".repeat(150000));
    seed(other, "other", "secret elsewhere");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let picker: any,
      firstSignal: AbortSignal | undefined,
      firstRequest: string | undefined,
      switched = false,
      abortIndex = -1;
    const events: ProbeEvent[] = [];
    FullTextStore.prototype.scan = function (record, options = {}) {
      if (!firstSignal) {
        firstSignal = options.signal;
        firstRequest = options.requestId;
        return original.call(this, record, {
          ...options,
          readBlock: async (read) => {
            const n = await read();
            if (!switched) {
              switched = true;
              setTimeout(() => {
                picker.handleInput("\t");
                abortIndex = events.length;
                release();
              }, 0);
            }
            await gate;
            return n;
          },
        });
      }
      return original.call(this, record, options);
    };
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f") ||
          (k === "tui.input.tab" && d === "\t"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    switched &&
                    !frame.includes("Loading") &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-other")
                  ) {
                    stage = 2;
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => {
              release();
              picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(firstSignal?.aborted, true);
      assert.ok(abortIndex >= 0);
      assert.equal(
        events
          .slice(abortIndex)
          .filter((e) => e.kind === "readStart" && e.requestId === firstRequest)
          .length,
        0,
      );
    } finally {
      release();
      stop();
      FullTextStore.prototype.scan = original;
    }
  }));

test("current scope reads a same-tree file alias without enumerating its target slug", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      root = join(dir, "sessions"),
      base = join(root, cwdDirName("/project")),
      target = join(root, "B", "x.jsonl"),
      alias = join(base, "y.jsonl");
    seed(target, "id", "unique phrase inside");
    mkdirSync(base, { recursive: true });
    fs.symlinkSync(target, alias);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("unique");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === dirname(target))
          .length,
        0,
      );
      assert.ok(
        events.some(
          (e) =>
            e.kind === "readStart" &&
            e.path === alias &&
            e.requestId.startsWith("picker-text-"),
        ),
      );
    } finally {
      stop();
    }
  }));

test("shutdown zero-byte continuation failure preserves a warmed real picker Full cache", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { setContinuationOpsOverride } = await import(
        "../../src/fork/continuation.ts"
      ),
      { default: plugin } = await import("../../src/index.ts"),
      { setPending } = await import("../../src/state.ts"),
      { subscribeMutations } = await import(
        "../../src/fork/mutation-events.ts"
      ),
      { rebuildSidecarSync } = await import(
        "../../src/fork/archive-sidecar.ts"
      );
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      fragment = join(dir, "sessions", slug, "x.jsonl");
    seed(archive, "id", "secret body");
    const replay = JSON.stringify({
      type: "message",
      id: "m2",
      parentId: "m1",
      message: { role: "assistant", content: "secret body" },
    });
    const archiveText = fs.readFileSync(archive, "utf8").replace(
      JSON.stringify({
        type: "message",
        id: "m2",
        message: { role: "assistant", content: "secret body" },
      }),
      replay,
    );
    writeFileSync(archive, archiveText);
    mkdirSync(dirname(fragment), { recursive: true });
    writeFileSync(fragment, `${replay}\n`);
    assert.equal(rebuildSidecarSync(archive).status, "written");
    setPending("sdk", {
      path: fragment,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      results: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e)),
      unsubscribe = subscribeMutations((r) => results.push(r));
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, fn: Function) => handlers.set(n, fn),
      getSessionName: () => "name",
    };
    plugin(pi as never);
    let stage = 0,
      scansBefore = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: {
        getSessionId: () => "sdk",
        getSessionFile: () => fragment,
      },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    scansBefore = events.filter(
                      (e) =>
                        e.kind === "scan" &&
                        e.requestId.startsWith("picker-text-"),
                    ).length;
                    const restoreOps = setContinuationOpsOverride({
                      unlink: () => {
                        throw Error("unlink denied");
                      },
                    });
                    try {
                      handlers.get("session_shutdown")!(
                        { reason: "quit" },
                        ctx,
                      );
                    } finally {
                      restoreOps();
                    }
                    setTimeout(() => {
                      assert.equal(
                        picker.props.state.records[0].info.allMessagesText.includes(
                          "secret body",
                        ),
                        true,
                      );
                      stage = 3;
                      picker.handleInput("\u001b");
                    }, 40);
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    };
    try {
      await runSessions(pi as never, ctx as never, "archived");
      assert.equal(stage, 3);
      assert.equal(results.length, 1);
      assert.equal(results[0]?.performed, false);
      assert.equal(results[0]?.partial, true);
      assert.equal(scansBefore, 1);
      assert.equal(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length,
        1,
      );
    } finally {
      stopRead();
      unsubscribe();
    }
  }));

test("repeated failed continuation unlink preserves warmed Full cache and epoch", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts");
    const originalApply = FullTextStore.prototype.applyMutation;
    const epochPairs: number[][] = [];
    FullTextStore.prototype.applyMutation = function (result) {
      const before = this.epoch;
      originalApply.call(this, result);
      epochPairs.push([before, this.epoch]);
    };
    const fs = (await import("node:fs")).default,
      { setContinuationOpsOverride } = await import(
        "../../src/fork/continuation.ts"
      ),
      { default: plugin } = await import("../../src/index.ts"),
      { setPending } = await import("../../src/state.ts"),
      { subscribeMutations } = await import(
        "../../src/fork/mutation-events.ts"
      ),
      { rebuildSidecarSync } = await import(
        "../../src/fork/archive-sidecar.ts"
      );
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      fragment = join(dir, "sessions", slug, "x.jsonl");
    seed(archive, "id", "secret body");
    const replay = JSON.stringify({
      type: "message",
      id: "m2",
      parentId: "m1",
      message: { role: "assistant", content: "secret body" },
    });
    const archiveText = fs.readFileSync(archive, "utf8").replace(
      JSON.stringify({
        type: "message",
        id: "m2",
        message: { role: "assistant", content: "secret body" },
      }),
      replay,
    );
    writeFileSync(archive, archiveText);
    mkdirSync(dirname(fragment), { recursive: true });
    writeFileSync(fragment, `${replay}\n`);
    assert.equal(rebuildSidecarSync(archive).status, "written");
    setPending("sdk", {
      path: fragment,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      results: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e)),
      unsubscribe = subscribeMutations((r) => results.push(r));
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, fn: Function) => handlers.set(n, fn),
      getSessionName: () => "name",
    };
    plugin(pi as never);
    let stage = 0,
      scansBefore = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: {
        getSessionId: () => "sdk",
        getSessionFile: () => fragment,
      },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    scansBefore = events.filter(
                      (e) =>
                        e.kind === "scan" &&
                        e.requestId.startsWith("picker-text-"),
                    ).length;
                    const restoreOps = setContinuationOpsOverride({
                      unlink: () => {
                        throw Error("unlink denied");
                      },
                    });
                    try {
                      handlers.get("session_shutdown")!(
                        { reason: "quit" },
                        ctx,
                      );
                      handlers.get("session_shutdown")!(
                        { reason: "quit" },
                        ctx,
                      );
                    } finally {
                      restoreOps();
                    }
                    setTimeout(() => {
                      assert.equal(
                        picker.props.state.records[0].info.allMessagesText.includes(
                          "secret body",
                        ),
                        true,
                      );
                      stage = 3;
                      picker.handleInput("\u001b");
                    }, 40);
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    };
    try {
      await runSessions(pi as never, ctx as never, "archived");
      assert.equal(stage, 3);
      assert.equal(results.length, 2);
      assert.equal(results[1]?.performed, false);
      assert.ok(epochPairs.length >= 2);
      assert.ok(epochPairs.every(([before, after]) => before === after));
      assert.equal(results[0]?.performed, false);
      assert.equal(results[0]?.partial, true);
      assert.equal(scansBefore, 1);
      assert.equal(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length,
        1,
      );
    } finally {
      FullTextStore.prototype.applyMutation = originalApply;
      stopRead();
      unsubscribe();
    }
  }));

test("shutdown successful append with unlink failure refreshes warmed Full and keeps row", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { setContinuationOpsOverride } = await import(
        "../../src/fork/continuation.ts"
      ),
      { default: plugin } = await import("../../src/index.ts"),
      { setPending } = await import("../../src/state.ts"),
      { subscribeMutations } = await import(
        "../../src/fork/mutation-events.ts"
      ),
      { rebuildSidecarSync } = await import(
        "../../src/fork/archive-sidecar.ts"
      );
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      fragment = join(dir, "sessions", slug, "x.jsonl");
    seed(archive, "id", "secret body");
    const replay = JSON.stringify({
      type: "message",
      id: "m2",
      parentId: "m1",
      message: { role: "assistant", content: "secret body" },
    });
    const archiveText = fs.readFileSync(archive, "utf8").replace(
      JSON.stringify({
        type: "message",
        id: "m2",
        message: { role: "assistant", content: "secret body" },
      }),
      replay,
    );
    writeFileSync(archive, archiveText);
    mkdirSync(dirname(fragment), { recursive: true });
    writeFileSync(
      fragment,
      `${JSON.stringify({ type: "message", id: "m3", parentId: "m2", message: { role: "assistant", content: "fresh appended needle" } })}\n`,
    );
    assert.equal(rebuildSidecarSync(archive).status, "written");
    setPending("sdk", {
      path: fragment,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      results: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e)),
      unsubscribe = subscribeMutations((r) => results.push(r));
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, fn: Function) => handlers.set(n, fn),
      getSessionName: () => "name",
    };
    plugin(pi as never);
    let stage = 0,
      scansBefore = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: {
        getSessionId: () => "sdk",
        getSessionFile: () => fragment,
      },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    scansBefore = events.filter(
                      (e) =>
                        e.kind === "scan" &&
                        e.requestId.startsWith("picker-text-"),
                    ).length;
                    const restoreOps = setContinuationOpsOverride({
                      unlink: () => {
                        throw Error("unlink denied");
                      },
                    });
                    try {
                      handlers.get("session_shutdown")!(
                        { reason: "quit" },
                        ctx,
                      );
                    } finally {
                      restoreOps();
                    }
                    setTimeout(() => {
                      assert.equal(
                        picker.props.state.records[0].info.allMessagesText.includes(
                          "fresh appended needle",
                        ),
                        true,
                      );
                      assert.notEqual(
                        matchScore(
                          picker.props.state.records[0].info,
                          parseQuery('"fresh appended needle"'),
                        ),
                        undefined,
                      );
                      stage = 3;
                      picker.handleInput("\u001b");
                    }, 250);
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    };
    try {
      await runSessions(pi as never, ctx as never, "archived");
      assert.equal(stage, 3);
      assert.equal(results.length, 1);
      assert.equal(results[0]?.performed, true);
      assert.equal(results[0]?.partial, true);
      assert.equal(scansBefore, 1);
      assert.equal(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length,
        2,
      );
      assert.equal(fs.existsSync(fragment), true);
    } finally {
      stopRead();
      unsubscribe();
    }
  }));

test("shutdown continuation append invalidates and refreshes a live picker Full body", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      originalApply = FullTextStore.prototype.applyMutation;
    const delivered: string[] = [];
    FullTextStore.prototype.applyMutation = function (result) {
      delivered.push(result.operationId);
      return originalApply.call(this, result);
    };
    const { default: plugin } = await import("../../src/index.ts"),
      { setPending } = await import("../../src/state.ts"),
      { subscribeMutations } = await import(
        "../../src/fork/mutation-events.ts"
      ),
      { rebuildSidecarSync } = await import(
        "../../src/fork/archive-sidecar.ts"
      );
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      fragment = join(dir, "sessions", slug, "x.jsonl");
    seed(archive, "id", "secret body");
    mkdirSync(dirname(fragment), { recursive: true });
    const tail = `${JSON.stringify({ type: "message", id: "m3", parentId: "m2", message: { role: "user", content: "newneedle" } })}\n`;
    writeFileSync(fragment, tail);
    assert.equal(rebuildSidecarSync(archive).status, "written");
    setPending("sdk", {
      path: fragment,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      results: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e)),
      unsubscribe = subscribeMutations((r) => results.push(r));
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, f: Function) => handlers.set(n, f),
      getSessionName: () => "name",
    };
    plugin(pi as never);
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: {
        getSessionId: () => "sdk",
        getSessionFile: () => fragment,
      },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n"),
                    record = picker.props.state.records[0];
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
                  } else if (
                    stage === 2 &&
                    !frame.includes("Loading") &&
                    record?.info.allMessagesText.includes("newneedle")
                  ) {
                    stage = 3;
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
    };
    try {
      await runSessions(pi as never, ctx as never, "archived");
      assert.equal(stage, 3);
      assert.equal(results.length, 1);
      assert.equal(results[0]?.performed, true);
      assert.deepEqual(delivered, [results[0]!.operationId]);
      const { publishMutation } = await import(
        "../../src/fork/mutation-events.ts"
      );
      publishMutation(results[0]!);
      assert.deepEqual(delivered, [results[0]!.operationId]);
      assert.equal(existsSync(fragment), false);
      assert.ok(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length >= 2,
      );
    } finally {
      FullTextStore.prototype.applyMutation = originalApply;
      stopRead();
      unsubscribe();
    }
  }));

test("host-consumed ctrl+f then escape returns focus so ctrl+o enables Full", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "secret body");
    let stage = 0,
      overlay = false,
      focusReturned = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const dispatch = (data: string) => {
              if (data === "\u0006") {
                overlay = true;
                return;
              }
              if (overlay && data === "\u001b") {
                overlay = false;
                focusReturned = true;
                return;
              }
              if (!overlay) picker.handleInput(data);
            };
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    dispatch("secret");
                    dispatch("\u0006");
                    assert.equal(overlay, true);
                    dispatch("\u001b");
                    assert.equal(focusReturned, true);
                    dispatch("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    dispatch("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    };
    await runSessions({} as never, ctx as never, "");
    assert.equal(stage, 2);
    assert.equal(focusReturned, true);
  }));

test("Full explicitly refuses overlapping session roots without discovering or reading targets", async () =>
  env(async (dir) => {
    const { symlinkSync } = await import("node:fs"),
      archive = join(dir, "sessions-archive"),
      file = join(archive, cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "secret");
    symlinkSync(archive, join(dir, "sessions"));
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    const notices: string[] = [];
    let attempted = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          k === "tui.select.cancel" && d === "\u001b",
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (!attempted && !frame.includes("Loading")) {
                    attempted = true;
                    picker.handleInput("\u0006");
                    setTimeout(() => picker.handleInput("\u001b"), 20);
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(attempted, true);
      assert.ok(
        notices.some((m) => m.includes("Full-text search unavailable")),
      );
      assert.equal(
        events.filter(
          (e) =>
            e.kind === "readdir" || e.kind === "scan" || e.kind === "readStart",
        ).length,
        0,
      );
    } finally {
      stop();
    }
  }));

test("catalog-only same-range reload aborts catalog but not an in-flight Full scan", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
      origText = FullTextStore.prototype.scan,
      origLoad = SessionCatalog.prototype.load;
    const base = join(dir, "sessions", cwdDirName("/project"));
    for (let i = 0; i < 40; i++)
      seed(
        join(base, `${String(i).padStart(2, "0")}.jsonl`),
        `id${i}`,
        "needle " + "x".repeat(150000),
      );
    let picker: any,
      releaseCatalog!: () => void,
      releaseText!: () => void,
      watchdog: ReturnType<typeof setTimeout> | undefined;
    const refreshWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        releaseCatalog();
        releaseText();
        picker.handleInput("\u001b");
      }, 5000);
      watchdog.unref();
    };
    const cg = new Promise<void>((r) => (releaseCatalog = r)),
      tg = new Promise<void>((r) => (releaseText = r));
    const signals: AbortSignal[] = [],
      textSignals: AbortSignal[] = [];
    let calls = 0,
      reads = 0,
      reloaded = false,
      textAliveAtReload = false,
      firstTextSignal: AbortSignal | undefined;
    SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
      const call = ++calls;
      if (options.signal) signals.push(options.signal);
      return origLoad.call(this, scope, cwd, {
        ...options,
        readBlock: async (read) => {
          const n = await read();
          if (call === 1 && ++reads > 128) await cg;
          return n;
        },
      });
    };
    FullTextStore.prototype.scan = function (record, options = {}) {
      if (options.signal) textSignals.push(options.signal);
      if (!firstTextSignal) {
        firstTextSignal = options.signal;
        return origText.call(this, record, {
          ...options,
          readBlock: async (read) => {
            const n = await read();
            if (!reloaded) {
              reloaded = true;
              setTimeout(() => {
                picker.props.onReload(picker.props.state.scope);
                refreshWatchdog();
                textAliveAtReload = firstTextSignal?.aborted === false;
                releaseCatalog();
                releaseText();
              }, 0);
            }
            await tg;
            return n;
          },
        });
      }
      return origText.call(this, record, options);
    };
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (stage === 0 && frame.includes("32/40")) {
                    stage = 1;
                    picker.handleInput("needle");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    reloaded &&
                    calls >= 2 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, (result: unknown) => {
              if (watchdog) clearTimeout(watchdog);
              watchdog = undefined;
              done(result);
            });
            picker.render(120);
            refreshWatchdog();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(signals[0]?.aborted, true);
      assert.equal(textAliveAtReload, true);
      assert.equal(firstTextSignal?.aborted, true);
      /* picker close aborts it after successful publication */ assert.ok(
        textSignals.length > 0,
      );
    } finally {
      releaseCatalog();
      releaseText();
      if (watchdog) clearTimeout(watchdog);
      FullTextStore.prototype.scan = origText;
      SessionCatalog.prototype.load = origLoad;
    }
  }));

test("same-fingerprint current SDK write invalidates a warmed Full body", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "oldtoken");
    const fixed = new Date("2024-01-01");
    fs.utimesSync(file, fixed, fixed);
    const before = fs.statSync(file),
      events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.select.confirm" && d === "\r") ||
          (k === "app.session.rename" && d === "\u0012") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const pi = {
        setSessionName() {
          const text = fs
            .readFileSync(file, "utf8")
            .replace("oldtoken", "newtoken");
          writeFileSync(file, text);
          fs.utimesSync(file, fixed, fixed);
        },
      },
      ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => file },
        ui: {
          notify() {},
          custom: (factory: Function) =>
            new Promise((done) => {
              let picker: any,
                queued = false;
              const tui = {
                requestRender() {
                  if (queued) return;
                  queued = true;
                  setTimeout(() => {
                    queued = false;
                    const frame = picker.render(120).join("\n");
                    if (
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      frame.includes("title-id")
                    ) {
                      stage = 1;
                      picker.handleInput("oldtoken");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 1 &&
                      frame.includes("Text: Full") &&
                      frame.includes("title-id")
                    ) {
                      stage = 2;
                      picker.handleInput("\u0012");
                      picker.handleInput("renamed");
                      picker.handleInput("\r");
                    } else if (
                      stage === 2 &&
                      !frame.includes("Loading") &&
                      !frame.includes("title-id")
                    ) {
                      stage = 3;
                      for (let i = 0; i < 8; i++) picker.handleInput("\u007f");
                      picker.handleInput("newtoken");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 3 &&
                      frame.includes("Text: Full") &&
                      frame.includes("title-id")
                    ) {
                      stage = 4;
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
      };
    try {
      await runSessions(pi as never, ctx as never, "");
      assert.equal(stage, 4);
      assert.equal(fs.statSync(file).size, before.size);
      assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
      assert.ok(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length >= 2,
      );
    } finally {
      stop();
    }
  }));

test("same-fingerprint current SDK write then throw invalidates warmed Full through directory alias", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      file = join(dir, "sessions", "physical", "x.jsonl"),
      alias = join(dir, "sessions", cwdDirName("/project")),
      { FullTextStore } = await import("../../src/fork/full-text.ts");
    seed(file, "id", "oldtoken");
    fs.symlinkSync(dirname(file), alias);
    const originalApply = FullTextStore.prototype.applyMutation;
    let observed:
      | import("../../src/fork/mutation-log.ts").MutationResult
      | undefined;
    let epochBefore = -1,
      epochAfter = -1;
    FullTextStore.prototype.applyMutation = function (result) {
      observed = result;
      epochBefore = this.epoch;
      originalApply.call(this, result);
      epochAfter = this.epoch;
    };
    const fixed = new Date("2024-01-01");
    fs.utimesSync(file, fixed, fixed);
    const before = fs.statSync(file),
      events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.select.confirm" && d === "\r") ||
          (k === "app.session.rename" && d === "\u0012") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const pi = {
        setSessionName() {
          const text = fs
            .readFileSync(file, "utf8")
            .replace("oldtoken", "newtoken");
          writeFileSync(file, text);
          fs.utimesSync(file, fixed, fixed);
          throw Error("SDK write failed after changing content");
        },
      },
      ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => file },
        ui: {
          notify() {},
          custom: (factory: Function) =>
            new Promise((done) => {
              let picker: any,
                queued = false;
              const tui = {
                requestRender() {
                  if (queued) return;
                  queued = true;
                  setTimeout(() => {
                    queued = false;
                    const frame = picker.render(120).join("\n");
                    if (
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      frame.includes("title-id")
                    ) {
                      stage = 1;
                      picker.handleInput("oldtoken");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 1 &&
                      frame.includes("Text: Full") &&
                      frame.includes("title-id")
                    ) {
                      stage = 2;
                      picker.handleInput("\u0012");
                      picker.handleInput("renamed");
                      picker.handleInput("\r");
                    } else if (
                      stage === 2 &&
                      !frame.includes("Loading") &&
                      !frame.includes("title-id")
                    ) {
                      stage = 3;
                      for (let i = 0; i < 8; i++) picker.handleInput("\u007f");
                      picker.handleInput("newtoken");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 3 &&
                      frame.includes("Text: Full") &&
                      frame.includes("title-id")
                    ) {
                      stage = 4;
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
      };
    try {
      await runSessions(pi as never, ctx as never, "");
      assert.equal(stage, 4);
      assert.ok(observed);
      assert.equal(observed.performed, false);
      assert.equal(observed.partial, true);
      assert.equal(observed.mutationUncertain, true);
      assert.ok(epochAfter > epochBefore);
      assert.equal(fs.statSync(file).size, before.size);
      assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
      assert.ok(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length >= 2,
      );
    } finally {
      FullTextStore.prototype.applyMutation = originalApply;
      stop();
    }
  }));

test("same-fingerprint alias retarget during sibling rename reload does not attach stale Full text", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      root = join(dir, "sessions"),
      base = join(root, cwdDirName("/project")),
      alias = join(base, "alias.jsonl"),
      oldFile = join(root, "A", "x.jsonl"),
      newFile = join(root, "B", "x.jsonl"),
      changing = join(base, "rename.jsonl"),
      steady = join(base, "steady.jsonl");
    seed(oldFile, "alias", "oldtoken");
    seed(newFile, "alias", "newtoken");
    const fixed = new Date("2024-01-01");
    fs.utimesSync(oldFile, fixed, fixed);
    fs.utimesSync(newFile, fixed, fixed);
    mkdirSync(base, { recursive: true });
    fs.symlinkSync(oldFile, alias);
    seed(changing, "rename", "rename-body");
    seed(steady, "steady", "steady-body");
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0,
      steadyCount = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n"),
                    records = picker.props.state
                      .records as import("../../src/types.ts").SessionRecord[];
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    records.length === 3
                  ) {
                    stage = 1;
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    records
                      .find((r) => r.info.path === alias)
                      ?.info.allMessagesText.includes("oldtoken") &&
                    records
                      .find((r) => r.info.path === steady)
                      ?.info.allMessagesText.includes("steady-body")
                  ) {
                    stage = 2;
                    steadyCount = events.filter(
                      (e) =>
                        e.kind === "scan" &&
                        e.path === steady &&
                        e.requestId.startsWith("picker-text-"),
                    ).length;
                    fs.unlinkSync(alias);
                    fs.symlinkSync(newFile, alias);
                    picker.props.onRename(
                      records.find((r) => r.info.path === changing),
                      "Renamed",
                    );
                  } else if (
                    stage === 2 &&
                    !frame.includes("Loading") &&
                    records
                      .find((r) => r.info.path === alias)
                      ?.info.allMessagesText.includes("newtoken")
                  ) {
                    stage = 3;
                    assert.equal(
                      records
                        .find((r) => r.info.path === alias)
                        ?.info.allMessagesText.includes("oldtoken"),
                      false,
                    );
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3);
      assert.equal(steadyCount, 1);
      assert.equal(
        events.filter(
          (e) =>
            e.kind === "scan" &&
            e.path === steady &&
            e.requestId.startsWith("picker-text-"),
        ).length,
        1,
      );
    } finally {
      stop();
    }
  }));

test("same-range SDK mutation rejects an in-flight old-epoch body before publishing", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { FullTextStore } = await import("../../src/fork/full-text.ts"),
      original = FullTextStore.prototype.scan,
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "oldtoken");
    const fixed = new Date("2024-01-01");
    fs.utimesSync(file, fixed, fixed);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let picker: any,
      mutated = false,
      stage = 0;
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    FullTextStore.prototype.scan = function (record, options = {}) {
      if (!mutated)
        return original.call(this, record, {
          ...options,
          readBlock: async (read) => {
            const n = await read();
            if (!mutated) {
              mutated = true;
              setTimeout(() => {
                picker.props.onRename(
                  picker.props.state.records[0],
                  "new name",
                );
                release();
              }, 0);
            }
            await gate;
            return n;
          },
        });
      return original.call(this, record, options);
    };
    const pi = {
        setSessionName() {
          writeFileSync(
            file,
            fs.readFileSync(file, "utf8").replace("oldtoken", "newtoken"),
          );
          fs.utimesSync(file, fixed, fixed);
        },
      },
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => file },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("newtoken");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    mutated &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    assert.equal(
                      picker.props.state.records[0].info.allMessagesText.includes(
                        "oldtoken",
                      ),
                      false,
                    );
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => {
              release();
              picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    };
    try {
      await runSessions(pi as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.ok(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length >= 2,
      );
    } finally {
      release();
      stop();
      FullTextStore.prototype.scan = original;
    }
  }));

test("Full filter switch clears the body map and only scans the newly selected tree", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      original = FullTextStore.prototype.scan,
      slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "live.jsonl"),
      archive = join(dir, "sessions-archive", slug, "archive.jsonl");
    seed(live, "live", "secret live");
    seed(archive, "archive", "secret archive");
    let store: InstanceType<typeof FullTextStore> | undefined;
    FullTextStore.prototype.scan = function (record, options) {
      store = this;
      return original.call(this, record, options);
    };
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0,
      cleared = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-live")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-live")
                  ) {
                    assert.equal(store?.size, 1);
                    assert.equal(
                      events.filter(
                        (e) => e.kind === "scan" && e.path === archive,
                      ).length,
                      0,
                    );
                    stage = 2;
                    picker.handleInput("\u0014");
                    cleared = Number(store?.size) === 0;
                  } else if (
                    stage === 2 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-archive")
                  ) {
                    stage = 3;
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3);
      assert.equal(cleared, true);
      const scans = events
        .filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        )
        .map((e) => e.path);
      assert.deepEqual(scans, [live, archive]);
    } finally {
      stop();
      FullTextStore.prototype.scan = original;
    }
  }));

test("turning Full off and back on in the same range rescans released bodies", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "secret body");
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 2 &&
                    frame.includes("Text: Title") &&
                    !frame.includes("title-id")
                  ) {
                    stage = 3;
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 3 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 4;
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 4);
      assert.equal(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length,
        2,
      );
    } finally {
      stop();
    }
  }));

test("partial shutdown append invalidates warm Full and keeps the archive row visible", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { default: plugin } = await import("../../src/index.ts"),
      { setPending } = await import("../../src/state.ts"),
      { subscribeMutations } = await import(
        "../../src/fork/mutation-events.ts"
      ),
      { setContinuationOpsOverride } = await import(
        "../../src/fork/continuation.ts"
      ),
      { rebuildSidecarSync } = await import(
        "../../src/fork/archive-sidecar.ts"
      );
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      fragment = join(dir, "sessions", slug, "x.jsonl");
    seed(archive, "id", "secret body");
    mkdirSync(dirname(fragment), { recursive: true });
    const entry = JSON.stringify({
      type: "message",
      id: "m3",
      parentId: "m2",
      message: { role: "user", content: "added text" },
    });
    writeFileSync(fragment, `${entry}\n`);
    assert.equal(rebuildSidecarSync(archive).status, "written");
    setPending("sdk", {
      path: fragment,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      results: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e)),
      unsubscribe = subscribeMutations((r) => results.push(r));
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, f: Function) => handlers.set(n, f),
      getSessionName: () => "name",
    };
    plugin(pi as never);
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: {
        getSessionId: () => "sdk",
        getSessionFile: () => fragment,
      },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n"),
                    record = picker.props.state.records[0];
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    const reset = setContinuationOpsOverride({
                      append: (file, text) => {
                        fs.appendFileSync(file, text);
                        throw Error("after write");
                      },
                    });
                    try {
                      handlers.get("session_shutdown")!(
                        { reason: "quit" },
                        ctx,
                      );
                    } finally {
                      reset();
                    }
                  } else if (
                    stage === 2 &&
                    !frame.includes("Loading") &&
                    record?.info.allMessagesText.includes("added text")
                  ) {
                    stage = 3;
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
    };
    try {
      await runSessions(pi as never, ctx as never, "archived");
      assert.equal(stage, 3);
      assert.equal(results.length, 1);
      assert.equal(results[0]?.performed, true);
      assert.equal(results[0]?.partial, true);
      assert.equal(existsSync(fragment), true);
      assert.ok(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length >= 2,
      );
    } finally {
      stopRead();
      unsubscribe();
    }
  }));

test("Full searches an archive-internal read-only file alias", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      root = join(dir, "sessions-archive"),
      base = join(root, cwdDirName("/project")),
      target = join(root, "B", "x.jsonl"),
      alias = join(base, "y.jsonl");
    seed(target, "id", "midfile-needle");
    mkdirSync(base, { recursive: true });
    fs.symlinkSync(target, alias);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("midfile-needle");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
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
    };
    try {
      await runSessions({} as never, ctx as never, "archived");
      assert.equal(stage, 2);
      assert.ok(
        events.some(
          (e) =>
            e.kind === "readStart" &&
            e.path === alias &&
            e.requestId.startsWith("picker-text-"),
        ),
      );
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === dirname(target))
          .length,
        0,
      );
    } finally {
      stop();
    }
  }));

test("closing the picker aborts and discards in-flight Full reads", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      original = FullTextStore.prototype.scan,
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "secret " + "x".repeat(150000));
    let picker: any, release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let signal: AbortSignal | undefined,
      closedAt = -1;
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    FullTextStore.prototype.scan = function (record, options = {}) {
      signal = options.signal;
      return original.call(this, record, {
        ...options,
        readBlock: async (read) => {
          const n = await read();
          if (closedAt < 0) {
            picker.handleInput("\u001b");
            closedAt = events.length;
            release();
          }
          await gate;
          return n;
        },
      });
    };
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => {
              release();
              picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(stage, 1);
      assert.equal(signal?.aborted, true);
      assert.ok(closedAt >= 0);
      assert.equal(
        events
          .slice(closedAt)
          .filter(
            (e) =>
              e.kind === "readStart" && e.requestId.startsWith("picker-text-"),
          ).length,
        0,
      );
    } finally {
      release();
      stop();
      FullTextStore.prototype.scan = original;
    }
  }));

test("partial trash invalidates Full and removes only the successfully deleted row", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { setDeleteOpsOverride } = await import("../../src/fork/delete-ops.ts"),
      { FullTextStore } = await import("../../src/fork/full-text.ts"),
      originalApply = FullTextStore.prototype.applyMutation,
      slug = cwdDirName("/project"),
      parent = join(dir, "sessions", slug, "a.jsonl"),
      child = join(dir, "sessions", slug, "b.jsonl");
    seed(parent, "parent", "secret parent");
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: parent })}\n${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "title-child" } })}\n${JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: "secret child" } })}\n`,
    );
    const restore = setDeleteOpsOverride({
        trash: (paths) => {
          fs.rmSync(paths[0]!, { force: true, recursive: true });
          return false;
        },
        remove: () => {
          throw Error("denied");
        },
      }),
      results: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      events: ProbeEvent[] = [];
    FullTextStore.prototype.applyMutation = function (result) {
      results.push(result);
      return originalApply.call(this, result);
    };
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0;
    const notices: string[] = [];
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.select.confirm" && d === "\r") ||
          (k === "app.session.delete" && d === "\u0004") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n"),
                    rows = picker.props.state
                      .records as import("../../src/types.ts").SessionRecord[];
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    rows.length === 2
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    rows.every((r) => r.info.allMessagesText.includes("secret"))
                  ) {
                    stage = 2;
                    picker.props.state.selectedKey = parent;
                    picker.handleInput("\u0004");
                    picker.handleInput("\r");
                  } else if (
                    stage === 2 &&
                    !frame.includes("Loading") &&
                    rows.length === 1 &&
                    rows[0]?.info.path === child &&
                    rows[0]?.info.allMessagesText.includes("secret")
                  ) {
                    stage = 3;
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3);
      assert.equal(existsSync(parent), false);
      assert.equal(existsSync(child), true);
      assert.equal(results.length, 1);
      assert.equal(results[0]?.performed, true);
      assert.equal(results[0]?.partial, true);
      assert.ok(results[0]?.touched.includes(parent));
      assert.ok(
        notices.some((m) => m.includes("1 session") && m.includes("1 failed")),
      );
      assert.ok(
        events.filter(
          (e) =>
            e.kind === "scan" &&
            e.path === child &&
            e.requestId.startsWith("picker-text-"),
        ).length >= 2,
      );
    } finally {
      restore();
      FullTextStore.prototype.applyMutation = originalApply;
      stop();
    }
  }));

test("pre-SDK rename refusal preserves Full while inside-SDK failure invalidates it", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      original = FullTextStore.prototype.applyMutation,
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "secret body");
    const mutations: {
      result: import("../../src/fork/mutation-log.ts").MutationResult;
      before: number;
      after: number;
      size: number;
    }[] = [];
    FullTextStore.prototype.applyMutation = function (result) {
      const before = this.epoch;
      original.call(this, result);
      mutations.push({ result, before, after: this.epoch, size: this.size });
    };
    let stage = 0;
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    const pi = {
        setSessionName() {
          throw Error("SDK failure");
        },
      },
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => file },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n"),
                    record = picker.props.state.records[0];
                  if (stage === 0 && !frame.includes("Loading") && record) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    record?.info.allMessagesText.includes("secret body")
                  ) {
                    stage = 2;
                    const bad = {
                      ...record,
                      physicalIdentity: {
                        ...record.physicalIdentity,
                        ino: record.physicalIdentity.ino + 1,
                      },
                    };
                    picker.props.onRename(bad, "name");
                    assert.equal(mutations[0]?.result.performed, false);
                    assert.equal(mutations[0]?.result.mutationUncertain, false);
                    assert.equal(mutations[0]?.before, mutations[0]?.after);
                    assert.equal(mutations[0]?.size, 1);
                    picker.props.onRename(record, "name");
                  } else if (
                    stage === 2 &&
                    mutations.length === 2 &&
                    !frame.includes("Loading") &&
                    record?.info.allMessagesText.includes("secret body")
                  ) {
                    stage = 3;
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
    };
    try {
      await runSessions(pi as never, ctx as never, "");
      assert.equal(stage, 3);
      assert.equal(mutations[1]?.result.mutationUncertain, true);
      assert.equal(mutations[1]?.after, mutations[1]!.before + 1);
      assert.equal(mutations[1]?.size, 0);
      assert.ok(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length >= 2,
      );
    } finally {
      stop();
      FullTextStore.prototype.applyMutation = original;
    }
  }));

test("zero-byte append failure preserves warmed Full and mutation epoch", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      originalApply = FullTextStore.prototype.applyMutation,
      { default: plugin } = await import("../../src/index.ts"),
      { setPending } = await import("../../src/state.ts"),
      { setContinuationOpsOverride } = await import(
        "../../src/fork/continuation.ts"
      ),
      { rebuildSidecarSync } = await import(
        "../../src/fork/archive-sidecar.ts"
      );
    let stats:
      | {
          performed: boolean;
          partial: boolean;
          before: number;
          after: number;
          size: number;
        }
      | undefined;
    FullTextStore.prototype.applyMutation = function (result) {
      const before = this.epoch;
      originalApply.call(this, result);
      stats = {
        performed: result.performed,
        partial: result.partial,
        before,
        after: this.epoch,
        size: this.size,
      };
    };
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      fragment = join(dir, "sessions", slug, "x.jsonl");
    seed(archive, "id", "secret body");
    mkdirSync(dirname(fragment), { recursive: true });
    writeFileSync(
      fragment,
      `${JSON.stringify({ type: "message", id: "m3", parentId: "m2", message: { role: "user", content: "new" } })}\n`,
    );
    assert.equal(rebuildSidecarSync(archive).status, "written");
    setPending("sdk", {
      path: fragment,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, f: Function) => handlers.set(n, f),
      getSessionName: () => "name",
    };
    plugin(pi as never);
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: {
        getSessionId: () => "sdk",
        getSessionFile: () => fragment,
      },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    picker.handleInput("secret");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-id")
                  ) {
                    stage = 2;
                    const reset = setContinuationOpsOverride({
                      append: () => {
                        throw Error("zero bytes");
                      },
                    });
                    try {
                      handlers.get("session_shutdown")!(
                        { reason: "quit" },
                        ctx,
                      );
                    } finally {
                      reset();
                    }
                    setTimeout(() => {
                      stage = 3;
                      picker.handleInput("\u001b");
                    }, 30);
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    };
    try {
      await runSessions(pi as never, ctx as never, "archived");
      assert.equal(stage, 3);
      assert.equal(stats?.performed, false);
      assert.equal(stats?.partial, true);
      assert.equal(stats?.before, stats?.after);
      assert.equal(stats?.size, 1);
      assert.equal(
        events.filter(
          (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
        ).length,
        1,
      );
    } finally {
      stop();
      FullTextStore.prototype.applyMutation = originalApply;
    }
  }));

test("a separately mounted picker consumes nested shutdown and resume results exactly once", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      origApply = FullTextStore.prototype.applyMutation,
      { default: plugin } = await import("../../src/index.ts"),
      { setPending } = await import("../../src/state.ts"),
      { subscribeMutations } = await import(
        "../../src/fork/mutation-events.ts"
      );
    const slug = cwdDirName("/project"),
      current = join(dir, "sessions", slug, "current.jsonl"),
      selected = join(dir, "sessions-archive", slug, "selected.jsonl");
    seed(current, "current", "live body");
    seed(selected, "selected", "archive body");
    setPending("sdk", {
      path: current,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const delivered: string[] = [],
      published: string[] = [];
    FullTextStore.prototype.applyMutation = function (result) {
      delivered.push(result.operationId);
      return origApply.call(this, result);
    };
    const unsub = subscribeMutations((r) => published.push(r.operationId)),
      handlers = new Map<string, Function>();
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, f: Function) => handlers.set(n, f),
      getSessionName: () => "name",
    };
    plugin(pi as never);
    let stage = 0,
      nested: Promise<void> | undefined;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const active = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-current")
                  ) {
                    stage = 1;
                    picker.handleInput("live");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-current")
                  ) {
                    stage = 2;
                    const trigger = {
                      mode: "print",
                      cwd: "/project",
                      sessionManager: {
                        getSessionId: () => "sdk",
                        getSessionFile: () => current,
                      },
                      ui: {
                        notify() {},
                        select: async (_t: string, items: string[]) => items[0],
                      },
                      switchSession: async (
                        path: string,
                        opts: { withSession?: (ctx: unknown) => Promise<void> },
                      ) => {
                        handlers.get("session_shutdown")!(
                          { reason: "resume", targetSessionFile: path },
                          trigger,
                        );
                        await opts.withSession?.({ ui: { notify() {} } });
                        return { cancelled: false };
                      },
                    };
                    nested = runSessions(
                      pi as never,
                      trigger as never,
                      "archived",
                    ).then(() => {
                      stage = 3;
                      picker.handleInput("\u001b");
                    });
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    };
    try {
      await runSessions(pi as never, active as never, "");
      await nested;
      assert.equal(stage, 3);
      assert.equal(published.length, 2);
      assert.notEqual(published[0], published[1]);
      assert.deepEqual(delivered, published);
    } finally {
      unsub();
      FullTextStore.prototype.applyMutation = origApply;
    }
  }));

test("no-change and directory-only archive failures retain warmed Full and epoch", async () => {
  for (const preexisting of [true, false])
    await env(async (dir) => {
      const { FullTextStore } = await import("../../src/fork/full-text.ts"),
        { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
        original = FullTextStore.prototype.applyMutation,
        slug = cwdDirName("/project"),
        file = join(dir, "sessions", slug, "x.jsonl"),
        target = join(dir, "sessions-archive", slug);
      seed(file, "id", "secret body");
      if (preexisting) mkdirSync(target, { recursive: true });
      else mkdirSync(dirname(target), { recursive: true });
      let outcome:
        | {
            performed: boolean;
            partial: boolean;
            before: number;
            after: number;
            size: number;
          }
        | undefined;
      FullTextStore.prototype.applyMutation = function (result) {
        const before = this.epoch;
        original.call(this, result);
        outcome = {
          performed: result.performed,
          partial: result.partial,
          before,
          after: this.epoch,
          size: this.size,
        };
      };
      const stopGuard = setGuardProbe((e) => {
          if (e.kind === "before-move" && e.path === file)
            throw Error("first rename failed");
        }),
        events: ProbeEvent[] = [];
      const stop = setReadProbe((e) => events.push(e));
      let stage = 0;
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "app.tools.expand" && d === "\u000f"),
        };
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify() {},
          custom: (factory: Function) =>
            new Promise((done) => {
              let picker: any,
                queued = false;
              const tui = {
                requestRender() {
                  if (queued) return;
                  queued = true;
                  setTimeout(() => {
                    queued = false;
                    const frame = picker.render(120).join("\n"),
                      record = picker.props.state.records[0];
                    if (stage === 0 && !frame.includes("Loading") && record) {
                      stage = 1;
                      picker.handleInput("secret");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 1 &&
                      record?.info.allMessagesText.includes("secret body")
                    ) {
                      stage = 2;
                      picker.props.onToggleArchive(record);
                      setTimeout(() => tui.requestRender(), 30);
                    } else if (
                      stage === 2 &&
                      outcome &&
                      !frame.includes("Loading") &&
                      record?.info.allMessagesText.includes("secret body")
                    ) {
                      stage = 3;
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
      };
      try {
        await runSessions({} as never, ctx as never, "");
        assert.equal(stage, 3);
        assert.equal(outcome?.performed, !preexisting);
        assert.equal(outcome?.partial, true);
        assert.equal(outcome?.before, outcome?.after);
        assert.equal(outcome?.size, 1);
        assert.equal(
          events.filter(
            (e) => e.kind === "scan" && e.requestId.startsWith("picker-text-"),
          ).length,
          1,
        );
      } finally {
        stopGuard();
        stop();
        FullTextStore.prototype.applyMutation = original;
      }
    });
});

test("Title query does not stream session bodies beyond catalog metadata load", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "secret");
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let stage = 0,
      baseline = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          k === "tui.select.cancel" && d === "\u001b",
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: any,
              queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id")
                  ) {
                    stage = 1;
                    baseline = events.filter((e) => e.kind === "scan").length;
                    picker.handleInput("secret");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Title") &&
                    !frame.includes("title-id")
                  ) {
                    stage = 2;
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
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(baseline, 1);
      assert.equal(events.filter((e) => e.kind === "scan").length, baseline);
    } finally {
      stop();
    }
  }));

test("late duplicate winner body cannot reenter the completed picker range", async () =>
  env(async (dir) => {
    const { SessionCatalog } = await import(
      "../../src/fork/session-catalog.ts"
    );
    const { FullTextStore } = await import("../../src/fork/full-text.ts");
    const first = join(dir, "sessions", cwdDirName("/one"), "a.jsonl"),
      second = join(dir, "sessions", cwdDirName("/two"), "b.jsonl");
    seed(first, "same", "first-body");
    seed(second, "same", "second-body");
    const catalog = new SessionCatalog();
    const oldRow = (
      await catalog.load("current", "/one", { sources: ["live"] })
    )[0]!;
    const newRow = (
      await catalog.load("current", "/two", { sources: ["live"] })
    )[0]!;
    const originalLoad = SessionCatalog.prototype.load,
      originalScan = FullTextStore.prototype.scan;
    let releaseCatalog!: () => void, releaseBody!: () => void;
    const catalogGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    let bodyWaiting = false,
      bodyFinished = false,
      released = false,
      store: InstanceType<typeof FullTextStore> | undefined,
      stage = 0;
    SessionCatalog.prototype.load = async function (
      _scope,
      _cwd,
      options = {},
    ) {
      await options.onProgress?.([oldRow], {
        loaded: 1,
        total: 2,
        phase: "live",
      });
      await catalogGate;
      options.signal?.throwIfAborted();
      await options.onProgress?.([newRow], {
        loaded: 2,
        total: 2,
        phase: "live",
      });
      return [newRow];
    };
    FullTextStore.prototype.scan = function (record, options = {}) {
      store = this;
      if (record.info.path !== first)
        return originalScan.call(this, record, options);
      return originalScan
        .call(this, record, {
          ...options,
          readBlock: async (read) => {
            if (!bodyWaiting) {
              bodyWaiting = true;
              releaseCatalog();
              await bodyGate;
            }
            return read();
          },
        })
        .then((result) => {
          bodyFinished = true;
          return result;
        });
    };
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/one",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: {
              render(w: number): string[];
              handleInput(d: string): void;
            };
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (stage === 0 && frame.includes("title-same")) {
                    stage = 1;
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    bodyWaiting &&
                    !frame.includes("Loading")
                  ) {
                    stage = 2;
                    releaseBody();
                    released = true;
                    setTimeout(() => tui.requestRender(), 70);
                  } else if (
                    stage === 2 &&
                    bodyFinished &&
                    store &&
                    store.has(newRow)
                  ) {
                    stage = 3;
                    assert.equal(store.has(oldRow), false);
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => {
              if (!released) releaseBody();
              picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3);
    } finally {
      SessionCatalog.prototype.load = originalLoad;
      FullTextStore.prototype.scan = originalScan;
      releaseCatalog();
      releaseBody();
    }
  }));

test("mounted Full evicts same-fingerprint replaced archive after descendant failure", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
      { FullTextStore } = await import("../../src/fork/full-text.ts");
    const slug = cwdDirName("/project"),
      source = join(dir, "sessions", slug, "x.jsonl"),
      child = join(dir, "sessions", slug, "child.jsonl"),
      target = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(source, "new", "newtoken");
    seed(target, "old", "oldtoken");
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: source })}\n`,
    );
    const fixed = new Date("2024-01-01T00:00:00Z");
    fs.utimesSync(source, fixed, fixed);
    fs.utimesSync(target, fixed, fixed);
    const before = fs.statSync(target);
    assert.equal(fs.statSync(source).size, before.size);
    assert.equal(fs.statSync(source).mtimeMs, before.mtimeMs);
    let result:
        | import("../../src/fork/mutation-log.ts").MutationResult
        | undefined,
      epochBefore = 0,
      epochAfter = 0,
      stage = 0;
    const original = FullTextStore.prototype.applyMutation;
    FullTextStore.prototype.applyMutation = function (r) {
      epochBefore = this.epoch;
      original.call(this, r);
      epochAfter = this.epoch;
      result = r;
    };
    const stop = setGuardProbe((e) => {
      if (e.kind === "before-move" && e.path === child)
        throw Error("child failure");
    });
    try {
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "app.tools.expand" && d === "\u000f"),
        };
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify() {},
          custom: (factory: Function) =>
            new Promise((done) => {
              let picker: any,
                queued = false;
              const tui = {
                requestRender() {
                  if (queued) return;
                  queued = true;
                  setTimeout(() => {
                    queued = false;
                    const frame = picker.render(120).join("\n"),
                      rows = picker.props.state.records;
                    if (
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      rows.some((r: any) => r.info.path === target)
                    ) {
                      stage = 1;
                      picker.handleInput("token");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 1 &&
                      rows.some(
                        (r: any) =>
                          r.info.path === target &&
                          r.info.allMessagesText.includes("oldtoken"),
                      ) &&
                      rows.some(
                        (r: any) =>
                          r.info.path === source &&
                          r.info.allMessagesText.includes("newtoken"),
                      )
                    ) {
                      stage = 2;
                      picker.props.onToggleArchive(
                        rows.find((r: any) => r.info.path === source),
                      );
                      setTimeout(() => tui.requestRender(), 40);
                    } else if (
                      stage === 2 &&
                      result &&
                      !frame.includes("Loading") &&
                      rows.some(
                        (r: any) =>
                          r.info.path === target &&
                          r.info.allMessagesText.includes("newtoken"),
                      )
                    ) {
                      stage = 3;
                      assert.ok(
                        !rows.some(
                          (r: any) =>
                            r.info.path === target &&
                            r.info.allMessagesText.includes("oldtoken"),
                        ),
                      );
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
      };
      await runSessions({} as never, ctx as never, "all");
      assert.equal(stage, 3);
      assert.equal(result?.performed, true);
      assert.equal(result?.partial, true);
      assert.ok(epochAfter > epochBefore);
      assert.equal(fs.statSync(target).size, before.size);
      assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);
      assert.equal(fs.existsSync(child), true);
    } finally {
      stop();
      FullTextStore.prototype.applyMutation = original;
    }
  }));

test("mounted Full stops mid-scan and warns when the other root becomes overlapping", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { FullTextStore } = await import("../../src/fork/full-text.ts"),
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl"),
      archive = join(dir, "sessions-archive");
    seed(file, "id", "x".repeat(200000) + "hidden-needle");
    mkdirSync(archive);
    const events: ProbeEvent[] = [],
      notices: string[] = [];
    const stop = setReadProbe((e) => events.push(e)),
      original = FullTextStore.prototype.scan;
    let changed = false,
      published: unknown = "pending",
      stage = 0;
    FullTextStore.prototype.scan = async function (record, options = {}) {
      const value = await original.call(this, record, {
        ...options,
        readBlock: async (read) => {
          const n = await read();
          if (!changed) {
            changed = true;
            fs.renameSync(archive, `${archive}.old`);
            fs.symlinkSync(join(dir, "sessions"), archive);
          }
          return n;
        },
      });
      published = value;
      return value;
    };
    try {
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "app.tools.expand" && d === "\u000f"),
        };
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify: (m: string) => notices.push(m),
          custom: (factory: Function) =>
            new Promise((done) => {
              let picker: any,
                queued = false;
              const tui = {
                requestRender() {
                  if (queued) return;
                  queued = true;
                  setTimeout(() => {
                    queued = false;
                    const frame = picker.render(120).join("\n");
                    if (
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      picker.props.state.records.length
                    ) {
                      stage = 1;
                      picker.handleInput("hidden-needle");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 1 &&
                      notices.some((m) => /overlap/i.test(m))
                    ) {
                      stage = 2;
                      assert.ok(
                        !picker.props.state.records.some((r: any) =>
                          r.info.allMessagesText.includes("hidden-needle"),
                        ),
                      );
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
      };
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(changed, true);
      assert.equal(published, "pending");
      assert.equal(
        events.filter(
          (e) =>
            e.kind === "readStart" && e.requestId.startsWith("picker-text-"),
        ).length,
        1,
      );
    } finally {
      stop();
      FullTextStore.prototype.scan = original;
    }
  }));

test("retargeted live file alias never reads archive body while independent archive row remains searchable", async () => {
  const fs = (await import("node:fs")).default;
  for (const filter of ["active", "all"] as const)
    await env(async (dir) => {
      const slug = cwdDirName("/project"),
        alias = join(dir, "sessions", slug, "alias.jsonl"),
        live = join(dir, "sessions", "other", "live.jsonl"),
        archived = join(dir, "sessions-archive", slug, "archive.jsonl");
      seed(live, "live", "live-neutral");
      seed(archived, "archive", "archive-secret");
      mkdirSync(dirname(alias), { recursive: true });
      fs.symlinkSync(live, alias);
      let stage = 0,
        frameAfter = "";
      const events: ProbeEvent[] = [],
        stop = setReadProbe((e) => {
          if (stage >= 1) events.push(e);
        });
      try {
        const theme = {
            fg: (_: string, s: string) => s,
            bg: (_: string, s: string) => s,
            bold: (s: string) => s,
          },
          bindings = {
            matches: (d: string, k: string) =>
              (k === "tui.select.cancel" && d === "\u001b") ||
              (k === "app.tools.expand" && d === "\u000f"),
          };
        const ctx = {
          mode: "tui",
          cwd: "/project",
          sessionManager: { getSessionFile: () => undefined },
          ui: {
            notify() {},
            custom: (factory: Function) =>
              new Promise((done) => {
                let picker: any,
                  queued = false;
                const tui = {
                  requestRender() {
                    if (queued) return;
                    queued = true;
                    setTimeout(() => {
                      queued = false;
                      const frame = picker.render(120).join("\n"),
                        rows = picker.props.state.records;
                      if (
                        stage === 0 &&
                        !frame.includes("Loading") &&
                        rows.some((r: any) => r.info.path === alias) &&
                        (filter === "active" ||
                          rows.some((r: any) => r.info.path === archived))
                      ) {
                        stage = 1;
                        fs.unlinkSync(alias);
                        fs.symlinkSync(archived, alias);
                        picker.handleInput("archive-secret");
                        picker.handleInput("\u000f");
                        setTimeout(() => {
                          frameAfter = picker.render(120).join("\n");
                          stage = 2;
                          picker.handleInput("\u001b");
                        }, 500);
                      }
                    }, 16);
                  },
                };
                picker = factory(tui, theme, bindings, done);
                picker.render(120);
                setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
              }),
          },
        };
        await runSessions({} as never, ctx as never, filter);
        assert.equal(stage, 2, filter);
        const textReads = events.filter(
          (e) =>
            e.kind === "readStart" && e.requestId.startsWith("picker-text-"),
        );
        assert.equal(
          textReads.filter((e) => e.path === alias).length,
          0,
          filter,
        );
        if (filter === "all") {
          assert.ok(textReads.some((e) => e.path === archived));
          assert.match(frameAfter, /title-archive/);
        } else {
          assert.equal(textReads.filter((e) => e.path === archived).length, 0);
          assert.doesNotMatch(frameAfter, /title-archive/);
        }
      } finally {
        stop();
      }
    });
});

test("gated multi-block Full scans release stale bodies for filter, scope, off and close", async () => {
  const { FullTextStore } = await import("../../src/fork/full-text.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts");
  for (const action of ["filter", "scope", "off", "close"] as const)
    await env(async (dir) => {
      const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
      seed(file, "id", "x".repeat(200000) + "late-secret-needle");
      let releaseText!: () => void,
        releaseCatalog!: () => void,
        releaseNext!: () => void,
        entered!: () => void,
        finishObserver!: () => void;
      const textGate = new Promise<void>((r) => (releaseText = r)),
        catalogGate = new Promise<void>((r) => (releaseCatalog = r)),
        nextGate = new Promise<void>((r) => (releaseNext = r)),
        textEntered = new Promise<void>((r) => (entered = r)),
        observerDone = new Promise<void>((r) => (finishObserver = r));
      const oldLoad = SessionCatalog.prototype.load,
        oldScan = FullTextStore.prototype.scan,
        events: ProbeEvent[] = [],
        stop = setReadProbe((e) => events.push(e));
      let calls = 0,
        closed = false,
        originalRecord: any,
        store: InstanceType<typeof FullTextStore> | undefined,
        oldSignal: AbortSignal | undefined,
        catalogSignal: AbortSignal | undefined,
        scanPromise: Promise<string | undefined> | undefined,
        abortIndex = -1,
        offCatalogAlive = false,
        afterRows: any[] = [];
      SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
        const first = ++calls === 1;
        if (first) catalogSignal = options.signal;
        return (async () => {
          if (!first) await nextGate;
          return oldLoad.call(this, scope, cwd, {
            ...options,
            onProgress: async (rows, progress) => {
              await options.onProgress?.(rows, progress);
              if (first) await catalogGate;
            },
          });
        })();
      };
      FullTextStore.prototype.scan = function (record, options = {}) {
        store = this;
        oldSignal = options.signal;
        let once = false;
        const promise = oldScan.call(this, record, {
          ...options,
          readBlock: async (read) => {
            const n = await read();
            if (!once) {
              once = true;
              entered();
              await textGate;
            }
            return n;
          },
        });
        scanPromise = promise;
        return promise;
      };
      try {
        const theme = {
            fg: (_: string, s: string) => s,
            bg: (_: string, s: string) => s,
            bold: (s: string) => s,
          },
          bindings = {
            matches: (d: string, k: string) =>
              (k === "tui.select.cancel" && d === "\u001b") ||
              (k === "app.tools.expand" && d === "\u000f") ||
              (k === "tui.input.tab" && d === "\t"),
          };
        let failure: unknown;
        const ctx = {
          mode: "tui",
          cwd: "/project",
          sessionManager: { getSessionFile: () => undefined },
          ui: {
            notify() {},
            custom: (factory: Function) =>
              new Promise((done) => {
                let picker: any,
                  queued = false,
                  launched = false;
                const tui = {
                  requestRender() {
                    if (queued || closed) return;
                    queued = true;
                    setTimeout(() => {
                      queued = false;
                      if (closed) return;
                      picker.render(120);
                      if (!launched && picker.props.state.records.length) {
                        launched = true;
                        originalRecord = picker.props.state.records[0];
                        picker.handleInput("late-secret-needle");
                        picker.handleInput("\u000f");
                        void (async () => {
                          try {
                            await textEntered;
                            abortIndex = events.length;
                            if (action === "filter")
                              picker.handleInput("\u0014");
                            else if (action === "scope")
                              picker.handleInput("\t");
                            else if (action === "off")
                              picker.handleInput("\u000f");
                            else picker.handleInput("\u001b");
                            if (action === "off")
                              offCatalogAlive = Boolean(
                                catalogSignal &&
                                  !catalogSignal.aborted &&
                                  picker.props.state.loading,
                              );
                            releaseText();
                            if (scanPromise)
                              await Promise.allSettled([scanPromise]);
                            await new Promise((r) => setTimeout(r, 30));
                            afterRows = picker.props.state.records;
                            releaseCatalog();
                            releaseNext();
                            if (action !== "close")
                              picker.handleInput("\u001b");
                          } catch (e) {
                            failure = e;
                            releaseText();
                            releaseCatalog();
                            releaseNext();
                            picker.handleInput("\u001b");
                          } finally {
                            finishObserver();
                          }
                        })();
                      }
                    }, 16);
                  },
                };
                picker = factory(tui, theme, bindings, (v: unknown) => {
                  closed = true;
                  done(v);
                });
                picker.render(120);
                setTimeout(() => {
                  releaseText();
                  releaseCatalog();
                  releaseNext();
                  picker.handleInput("\u001b");
                  finishObserver();
                }, 5000).unref();
              }),
          },
        };
        await runSessions({} as never, ctx as never, "");
        await observerDone;
        if (failure) throw failure;
        assert.ok(scanPromise, action);
        assert.equal(oldSignal?.aborted, true, action);
        const scans = events.filter(
          (e) =>
            e.kind === "readStart" &&
            e.path === file &&
            e.requestId.startsWith("picker-text-"),
        );
        assert.ok(scans.length > 0, action);
        const ids = new Set(
          scans.flatMap((e) => (e.kind === "readStart" ? [e.scanId] : [])),
        );
        for (const id of ids) {
          assert.equal(
            events
              .slice(abortIndex)
              .filter((e) => e.kind === "readStart" && e.scanId === id).length,
            0,
            action,
          );
          assert.ok(
            events
              .slice(abortIndex)
              .filter((e) => e.kind === "readBlock" && e.scanId === id)
              .length <= 1,
            action,
          );
        }
        assert.equal(store?.has(originalRecord), false, action);
        assert.ok(
          !store
            ?.project([originalRecord], true)[0]
            ?.info.allMessagesText.includes("late-secret-needle"),
          action,
        );
        assert.ok(
          !afterRows.some((r) =>
            r.info.allMessagesText.includes("late-secret-needle"),
          ),
          action,
        );
        if (action === "off") assert.equal(offCatalogAlive, true);
      } finally {
        releaseText();
        releaseCatalog();
        releaseNext();
        stop();
        SessionCatalog.prototype.load = oldLoad;
        FullTextStore.prototype.scan = oldScan;
      }
    });
});

test("closing picker after a completed Full hit releases map and detaches retained state without another render", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      original = FullTextStore.prototype.scan,
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "completed-secret");
    let store: InstanceType<typeof FullTextStore> | undefined,
      stage = 0;
    FullTextStore.prototype.scan = function (record, options = {}) {
      store = this;
      return original.call(this, record, options);
    };
    try {
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "app.tools.expand" && d === "\u000f"),
        };
      let retained: any,
        previousInfo: any,
        afterInfo: any,
        afterText: string | undefined,
        sizeAfter = -1,
        renderedBefore = false,
        renderedAfter = -1;
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify() {},
          custom: (factory: Function) =>
            new Promise((done) => {
              let picker: any,
                queued = false;
              const tui = {
                requestRender() {
                  if (queued) return;
                  queued = true;
                  setTimeout(() => {
                    queued = false;
                    const frame = picker.render(120).join("\n"),
                      state = picker.props.state,
                      record = state.records[0];
                    if (stage === 0 && !frame.includes("Loading") && record) {
                      stage = 1;
                      picker.handleInput("completed-secret");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 1 &&
                      record?.info.allMessagesText.includes("completed-secret")
                    ) {
                      stage = 2;
                      previousInfo = record.info;
                      renderedBefore = picker.list.visibleRows.some(
                        (row: any) => row.key === previousInfo.path,
                      );
                      assert.doesNotMatch(JSON.stringify(picker.list.visibleRows), /completed-secret/);
                      picker.handleInput("\u001b");
                      renderedAfter = picker.list.visibleRows.length;
                      retained = state.records[0];
                      afterInfo = retained.info;
                      afterText = afterInfo.allMessagesText;
                      sizeAfter = store?.size ?? -1;
                    }
                  }, 16);
                },
              };
              picker = factory(tui, theme, bindings, done);
              picker.render(120);
              setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
            }),
        },
      };
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      assert.equal(sizeAfter, 0);
      assert.equal(renderedBefore, true);
      assert.equal(renderedAfter, 0);
      assert.notEqual(afterInfo, previousInfo);
      assert.equal(afterText, retained.titleText);
      assert.doesNotMatch(afterText!, /completed-secret/);
    } finally {
      FullTextStore.prototype.scan = original;
    }
  }));

test("mounted delete reports late replacement refusal and refreshes stale Full row", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { setDeleteOpsOverride } = await import("../../src/fork/delete-ops.ts"),
      { FullTextStore } = await import("../../src/fork/full-text.ts"),
      originalApply = FullTextStore.prototype.applyMutation,
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl"),
      saved = join(dir, "saved.jsonl");
    seed(file, "original", "old secret");
    const original = fs.readFileSync(file),
      results: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      notices: string[] = [];
    const restore = setDeleteOpsOverride({
      trash: () => {
        fs.renameSync(file, saved);
        seed(file, "replacement", "new secret");
        return false;
      },
      remove: () => {
        throw Error("must not remove replacement");
      },
    });
    FullTextStore.prototype.applyMutation = function (r) {
      results.push(r);
      return originalApply.call(this, r);
    };
    let stage = 0;
    try {
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "tui.select.confirm" && d === "\r") ||
            (k === "app.session.delete" && d === "\u0004") ||
            (k === "app.tools.expand" && d === "\u000f"),
        },
        ctx = {
          mode: "tui",
          cwd: "/project",
          sessionManager: { getSessionFile: () => undefined },
          ui: {
            notify: (s: string) => notices.push(s),
            custom: (factory: Function) =>
              new Promise((done) => {
                let picker: any,
                  queued = false;
                const tui = {
                  requestRender() {
                    if (queued) return;
                    queued = true;
                    setTimeout(() => {
                      queued = false;
                      const frame = picker.render(120).join("\n"),
                        rows = picker.props.state.records;
                      if (
                        stage === 0 &&
                        !frame.includes("Loading") &&
                        rows.length
                      ) {
                        stage = 1;
                        picker.handleInput("secret");
                        picker.handleInput("\u000f");
                      } else if (
                        stage === 1 &&
                        rows[0]?.info.allMessagesText.includes("old secret")
                      ) {
                        stage = 2;
                        picker.handleInput("\u0004");
                        picker.handleInput("\r");
                      } else if (
                        stage === 2 &&
                        !frame.includes("Loading") &&
                        rows[0]?.rawId === "replacement" &&
                        rows[0]?.info.allMessagesText.includes("new secret")
                      ) {
                        stage = 3;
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
        };
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3, JSON.stringify(notices));
      assert.ok(
        notices.some((n) => /invalid session destination/i.test(n)),
        JSON.stringify(notices),
      );
      assert.equal(results.length, 1);
      assert.equal(results[0]!.refusal, "invalid-destination");
      assert.equal(results[0]!.mutationUncertain, true);
      assert.equal(results[0]!.successfulSessions.length, 0);
      assert.deepEqual(fs.readFileSync(saved), original);
      assert.match(fs.readFileSync(file, "utf8"), /replacement/);
    } finally {
      restore();
      FullTextStore.prototype.applyMutation = originalApply;
    }
  }));

test("unchanged failed trash and fallback retain mounted rows and warm Full body", async () =>
  env(async (dir) => {
    const { setDeleteOpsOverride } = await import(
        "../../src/fork/delete-ops.ts"
      ),
      { FullTextStore } = await import("../../src/fork/full-text.ts"),
      originalScan = FullTextStore.prototype.scan,
      originalApply = FullTextStore.prototype.applyMutation,
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "secret body");
    let store: InstanceType<typeof FullTextStore> | undefined,
      scanCount = 0,
      epochBefore = -1,
      epochAfter = -1,
      stage = 0;
    const results: import("../../src/fork/mutation-log.ts").MutationResult[] =
      [];
    FullTextStore.prototype.scan = function (r, o) {
      store = this;
      scanCount++;
      return originalScan.call(this, r, o);
    };
    FullTextStore.prototype.applyMutation = function (r) {
      epochBefore = this.epoch;
      originalApply.call(this, r);
      epochAfter = this.epoch;
      results.push(r);
    };
    const restore = setDeleteOpsOverride({
      trash: () => false,
      remove: () => {
        throw Error("denied");
      },
    });
    const notices: string[] = [];
    try {
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "tui.select.confirm" && d === "\r") ||
            (k === "app.session.delete" && d === "\u0004") ||
            (k === "app.tools.expand" && d === "\u000f"),
        },
        ctx = {
          mode: "tui",
          cwd: "/project",
          sessionManager: { getSessionFile: () => undefined },
          ui: {
            notify: (s: string) => notices.push(s),
            custom: (factory: Function) =>
              new Promise((done) => {
                let picker: any,
                  queued = false;
                const tui = {
                  requestRender() {
                    if (queued) return;
                    queued = true;
                    setTimeout(() => {
                      queued = false;
                      const frame = picker.render(120).join("\n"),
                        rows = picker.props.state.records;
                      if (
                        stage === 0 &&
                        !frame.includes("Loading") &&
                        rows.length
                      ) {
                        stage = 1;
                        picker.handleInput("secret");
                        picker.handleInput("\u000f");
                      } else if (
                        stage === 1 &&
                        rows[0]?.info.allMessagesText.includes("secret body")
                      ) {
                        stage = 2;
                        picker.handleInput("\u0004");
                        picker.handleInput("\r");
                        setTimeout(() => tui.requestRender(), 30);
                      } else if (stage === 2 && results.length) {
                        stage = 3;
                        assert.equal(rows.length, 1);
                        assert.match(
                          rows[0].info.allMessagesText,
                          /secret body/,
                        );
                        assert.equal(store?.has(rows[0]), true);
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
        };
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 3, JSON.stringify(notices));
      assert.equal(results.length, 1);
      assert.equal(results[0]!.performed, false);
      assert.equal(results[0]!.mutationUncertain, false);
      assert.equal(epochAfter, epochBefore);
      assert.equal(scanCount, 1);
    } finally {
      restore();
      FullTextStore.prototype.scan = originalScan;
      FullTextStore.prototype.applyMutation = originalApply;
    }
  }));

test("same-slug delete and rename preserve a warm later-batch Full body without rescanning", async () => {
  for (const action of ["delete", "rename"] as const)
    await env(async (dir) => {
      const { FullTextStore } = await import("../../src/fork/full-text.ts"),
        { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
        originalScan = FullTextStore.prototype.scan,
        originalLoad = SessionCatalog.prototype.load,
        base = join(dir, "sessions", cwdDirName("/project")),
        root = join(base, "00.jsonl"),
        sibling = join(base, "39.jsonl");
      mkdirSync(base, { recursive: true });
      for (let i = 0; i < 40; i++) {
        const file = join(base, `${String(i).padStart(2, "0")}.jsonl`);
        writeFileSync(
          file,
          `${JSON.stringify({ type: "session", version: 3, id: `id-${i}`, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: `title-${i}` } })}\n${JSON.stringify({ type: "message", id: "n", message: { role: "assistant", content: `needle body-${i}` } })}\n`,
        );
      }
      let store: InstanceType<typeof FullTextStore> | undefined,
        siblingRecord: import("../../src/types.ts").SessionRecord | undefined,
        postMutation = false,
        gated = false,
        heldBody = false,
        stage = 0;
      const events: ProbeEvent[] = [],
        stop = setReadProbe((e) => {
          if (postMutation) events.push(e);
        });
      FullTextStore.prototype.scan = function (r, o) {
        store = this;
        return originalScan.call(this, r, o);
      };
      SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
        const cb = options.onProgress;
        return originalLoad.call(this, scope, cwd, {
          ...options,
          onProgress: async (rows, progress) => {
            await cb?.(rows, progress);
            if (
              postMutation &&
              !gated &&
              progress.phase === "live" &&
              progress.total > 32 &&
              progress.loaded === 32
            ) {
              gated = true;
              assert.equal(
                rows.some((r) => r.info.path === sibling),
                false,
              );
              heldBody = !!siblingRecord && !!store?.has(siblingRecord);
              await new Promise((resolve) => setTimeout(resolve, 60));
            }
          },
        });
      };
      const notices: string[] = [];
      try {
        const theme = {
            fg: (_: string, s: string) => s,
            bg: (_: string, s: string) => s,
            bold: (s: string) => s,
          },
          bindings = {
            matches: (d: string, k: string) =>
              (k === "tui.select.cancel" && d === "\u001b") ||
              (k === "tui.select.confirm" && d === "\r") ||
              (k === "app.session.delete" && d === "\u0004") ||
              (k === "app.session.rename" && d === "\u0012") ||
              (k === "app.tools.expand" && d === "\u000f"),
          },
          ctx = {
            mode: "tui",
            cwd: "/project",
            sessionManager: { getSessionFile: () => undefined },
            ui: {
              notify: (s: string) => notices.push(s),
              custom: (factory: Function) =>
                new Promise((done) => {
                  let picker: any,
                    queued = false;
                  const tui = {
                    requestRender() {
                      if (queued) return;
                      queued = true;
                      setTimeout(() => {
                        queued = false;
                        const frame = picker.render(120).join("\n"),
                          rows = picker.props.state.records;
                        if (
                          stage === 0 &&
                          !frame.includes("Loading") &&
                          rows.length === 40
                        ) {
                          stage = 1;
                          picker.handleInput("needle");
                          picker.handleInput("\u000f");
                        } else if (
                          stage === 1 &&
                          rows
                            .find((r: any) => r.info.path === sibling)
                            ?.info.allMessagesText.includes("needle body-39")
                        ) {
                          siblingRecord = rows.find(
                            (r: any) => r.info.path === sibling,
                          );
                          picker.props.state.selectedKey = root;
                          stage = 2;
                          picker.handleInput(
                            action === "delete" ? "\u0004" : "\u0012",
                          );
                        } else if (
                          stage === 2 &&
                          ((action === "delete" && frame.includes("Delete")) ||
                            (action === "rename" &&
                              frame.includes("Rename Session")))
                        ) {
                          stage = 3;
                          if (action === "rename")
                            picker.handleInput("renamed");
                          postMutation = true;
                          events.length = 0;
                          picker.handleInput("\r");
                        } else if (
                          stage === 3 &&
                          gated &&
                          !frame.includes("Loading") &&
                          rows
                            .find((r: any) => r.info.path === sibling)
                            ?.info.allMessagesText.includes("needle body-39")
                        ) {
                          stage = 4;
                          picker.handleInput("\u001b");
                        }
                      }, 16);
                    },
                  };
                  picker = factory(tui, theme, bindings, done);
                  picker.render(120);
                  setTimeout(() => picker.handleInput("\u001b"), 10000).unref();
                }),
            },
          };
        await runSessions({} as never, ctx as never, "");
        assert.equal(
          stage,
          4,
          `${action} ${JSON.stringify(notices)} gated=${gated}`,
        );
        assert.equal(
          heldBody,
          true,
          `${action}: warmed late row retained during partial publish`,
        );
        assert.ok(
          events.some((e) => e.kind === "readdir" && e.path === base),
          `${action}: affected directory re-enumerated`,
        );
        assert.equal(
          events.filter((e) => e.kind === "scan" && e.path === sibling).length,
          0,
          `${action}: sibling metadata/body rescanned`,
        );
      } finally {
        stop();
        FullTextStore.prototype.scan = originalScan;
        SessionCatalog.prototype.load = originalLoad;
      }
    });
});


test("real picker finds a Full query in a multi-block long line linearly", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "long.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "long-picker",
      cwd: "/project",
      timestamp: "2025-01-01",
    });
    const title = JSON.stringify({
      type: "message",
      id: "title",
      message: { role: "user", content: "title-long" },
    });
    const beforeContent =
      '{"type":"message","id":"body","message":{"role":"assistant","content":"';
    const initial = "needle-body-汉字🙂-";
    const pad =
      65535 -
      Buffer.byteLength(`${header}\n${title}\n`) -
      Buffer.byteLength(beforeContent) -
      Buffer.byteLength(initial);
    assert.ok(pad > 0);
    const body = `${initial}${"x".repeat(pad)}汉字🙂${"y".repeat(150 * 1024)}`;
    writeFileSync(
      file,
      `${header}\n${title}\n${beforeContent}${body}"}}\n`,
    );
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((event) => events.push(event));
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let picker: { render(w: number): string[]; handleInput(d: string): void };
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-long")
                  ) {
                    stage = 1;
                    picker.handleInput("needle-body");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("title-long")
                  ) {
                    stage = 2;
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 10000).unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      assert.equal(stage, 2);
      const splits = events.filter(
        (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
          event.kind === "lineSplit" &&
          event.source === "full-local" &&
          event.path === resolve(file),
      );
      assert.ok(splits.length >= 4);
      assert.ok(
        splits.every((event) => event.checkedChars <= event.decodedChars),
      );
      assert.equal(
        splits.reduce((sum, event) => sum + event.checkedChars, 0),
        splits.reduce((sum, event) => sum + event.decodedChars, 0),
      );
      assert.equal(
        events.filter(
          (event) =>
            event.kind === "scan" &&
            event.requestId.startsWith("picker-text-") &&
            event.path === resolve(file),
        ).length,
        1,
      );
    } finally {
      stop();
    }
  }));

test("Full queue bounds shared concurrency, enqueues each member once, and query changes do not rescan", async () =>
  env(async (dir) => {
    const { FullTextStore } = await import("../../src/fork/full-text.ts"),
      base = join(dir, "sessions", cwdDirName("/project")),
      files = Array.from({ length: 24 }, (_, i) =>
        join(base, `queue-${String(i).padStart(2, "0")}.jsonl`),
      );
    for (const [i, file] of files.entries())
      seed(file, `id${i}`, `needle body ${i}`);
    const origScan = FullTextStore.prototype.scan;
    let active = 0,
      maxActive = 0,
      scans = 0,
      blocked = false;
    let releaseAll!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      releaseAll = resolveGate;
    });
    FullTextStore.prototype.scan = async function (record, options = {}) {
      scans++;
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        if (!blocked) await gate;
        return await origScan.call(this, record, options);
      } finally {
        active--;
      }
    };
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((event) => events.push(event));
    let picker: any,
      stage = 0,
      queueAtQueryChange = -1,
      scansAtQueryChange = -1,
      rowsAtQueryChange = -1,
      watchdog: ReturnType<typeof setTimeout> | undefined;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.tools.expand" && d === "\u000f") ||
          (k === "tui.select.down" && d === "\u001b[B") ||
          (k === "tui.select.up" && d === "\u001b[A"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise((done) => {
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("title-id0")
                  ) {
                    stage = 1;
                    picker.handleInput("needle");
                    picker.handleInput("\u000f");
                    const waitForLimit = () => {
                      if (maxActive === 10) {
                        blocked = true;
                        releaseAll();
                      } else setTimeout(waitForLimit, 5);
                    };
                    setTimeout(waitForLimit, 5);
                  } else if (
                    stage === 1 &&
                    scans === 24 &&
                    picker.props.state.rows().length === 24
                  ) {
                    stage = 2;
                    queueAtQueryChange = events.filter(
                      (event) => event.kind === "fullTextQueueItem",
                    ).length;
                    scansAtQueryChange = scans;
                    rowsAtQueryChange = picker.props.state.rows().length;
                    picker.handleInput("\u007f");
                  } else if (
                    stage === 2 &&
                    picker.props.state.query === "needl" &&
                    picker.props.state.rows().length === 24
                  ) {
                    stage = 3;
                    assert.equal(scans, scansAtQueryChange);
                    assert.equal(
                      events.filter(
                        (event) => event.kind === "fullTextQueueItem",
                      ).length,
                      queueAtQueryChange,
                    );
                    assert.equal(rowsAtQueryChange, 24);
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            watchdog = setTimeout(() => {
              blocked = true;
              releaseAll();
              picker.handleInput("\u001b");
            }, 5000);
            watchdog.unref();
          }),
      },
    };
    try {
      await runSessions({} as never, ctx as never, "");
      if (watchdog) clearTimeout(watchdog);
      assert.equal(stage, 3);
      assert.equal(maxActive, 10);
      assert.equal(scans, 24);
      const queueEvents = events.filter(
        (event) => event.kind === "fullTextQueueItem",
      );
      assert.equal(queueEvents.length, 24);
      assert.equal(
        new Set(queueEvents.map((event) => event.path)).size,
        24,
      );
    } finally {
      FullTextStore.prototype.scan = origScan;
      stop();
    }
  }));

test("Full selection anchor survives pending verification until a user change or failure", async () => {
  const scenarios = [
    "restore",
    "restore-empty",
    "repeated-reload",
    "user-select",
    "mouse-select",
    "query-change",
    "validation-fail",
    "verified-before-projection",
  ] as const;
  for (const scenario of scenarios) {
    await env(async (dir) => {
      const { FullTextStore } = await import("../../src/fork/full-text.ts"),
        base = join(dir, "sessions", cwdDirName("/project")),
        aFile = join(base, "a.jsonl"),
        bFile = join(base, "b.jsonl");
      const writeSession = (
        file: string,
        id: string,
        title: string,
        body: string,
      ): void => {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(
          file,
          `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: title } })}\n${JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: body } })}\n`,
        );
      };
      writeSession(aFile, "a", "title-a", "secret-a");
      writeSession(
        bFile,
        "b",
        scenario === "restore-empty" ? "title-b" : "secret-b",
        "plain-b",
      );
      const withTitleMatch = scenario !== "restore-empty";
      const origScan = FullTextStore.prototype.scan;
      const origVerify = FullTextStore.prototype.verifyCached;
      const origMark = FullTextStore.prototype.markVerified;
      let blockA = false,
        blockB = false,
        failA = false,
        released = false,
        markHookCalls = 0,
        rowsBeforeProjectionHasA = false,
        selectedBeforeProjection: string | undefined;
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolveGate) => {
        releaseGate = resolveGate;
      });
      const release = () => {
        if (released) return;
        released = true;
        releaseGate();
      };
      const pathOf = (record: { info: { path: string } }) =>
        resolve(record.info.path);
      FullTextStore.prototype.verifyCached = function (record) {
        const path = pathOf(record);
        if (blockA && path === resolve(aFile)) return false;
        if (blockB && path === resolve(bFile)) return false;
        return origVerify.call(this, record);
      };
      FullTextStore.prototype.scan = async function (record, options = {}) {
        const path = pathOf(record);
        if (
          (blockA && path === resolve(aFile)) ||
          (blockB && path === resolve(bFile))
        ) {
          await gate;
          if (blockA && path === resolve(aFile) && failA) return undefined;
        }
        return origScan.call(this, record, options);
      };
      FullTextStore.prototype.markVerified = function (
        record,
        round,
        text,
      ) {
        const marked = origMark.call(this, record, round, text);
        if (
          marked &&
          scenario === "verified-before-projection" &&
          blockA &&
          pathOf(record) === resolve(aFile) &&
          markHookCalls === 0
        ) {
          markHookCalls++;
          const state = picker.props.state;
          const aRecord = state.records.find(
            (candidate: any) =>
              resolve(candidate.info.path) === resolve(aFile),
          );
          rowsBeforeProjectionHasA = state.rows().some(
            (row: any) => resolve(row.record.info.path) === resolve(aFile),
          );
          selectedBeforeProjection = state.selectedRow()?.record.info.path;
          assert.ok(aRecord);
          assert.equal(aRecord.info.allMessagesText, aRecord.titleText);
          assert.equal(rowsBeforeProjectionHasA, false);
          assert.equal(selectedBeforeProjection, resolve(bFile));
        }
        return marked;
      };
      const events: ProbeEvent[] = [];
      const stop = setReadProbe((event) => events.push(event));
      let picker: any,
        pickerTui: any,
        stage = 0,
        pendingAProjectionSeen = false,
        pendingRowsSeen = false,
        secondReloadTriggered = false,
        userMoved = false,
        mouseClicked = false,
        mouseHandled = false,
        queryChanged = false,
        gateReleased = false,
        failureReloadTriggered = false,
        pendingBProjectionSeen = false,
        watchdog: ReturnType<typeof setTimeout> | undefined;
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "app.tools.expand" && d === "\u000f") ||
            (k === "tui.select.down" && d === "\u001b[B") ||
            (k === "tui.select.up" && d === "\u001b[A"),
        };
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify() {},
          custom: (factory: Function) =>
            new Promise((done) => {
              let queued = false;
              const tui = {
                requestRender() {
                  if (queued) return;
                  queued = true;
                  setTimeout(() => {
                    queued = false;
                    const frame = picker.render(120).join("\n");
                    const state = picker.props.state;
                    const rows = state.rows();
                    const selectedPath = state.selectedRow()?.record.info.path;
                    if (stage === 0) {
                      if (!state.loading && state.records.length === 2) {
                        stage = 1;
                        picker.handleInput("secret");
                        picker.handleInput("\u000f");
                      }
                    } else if (stage === 1) {
                      if (
                        state.fullText &&
                        !state.loading &&
                        rows.some(
                          (row: any) =>
                            resolve(row.record.info.path) === resolve(aFile),
                        )
                      ) {
                        if (selectedPath !== resolve(aFile)) {
                          const index = rows.findIndex(
                            (row: any) =>
                              resolve(row.record.info.path) === resolve(aFile),
                          );
                          picker.handleInput(index === 0 ? "\u001b[A" : "\u001b[B");
                        } else {
                          stage = 2;
                          blockA = true;
                          blockB = true;
                          picker.props.onReload(state.scope);
                          stage = 3;
                        }
                      }
                    } else if (stage === 3) {
                      const records = state.records;
                      const a = records.find(
                        (record: any) =>
                          resolve(record.info.path) === resolve(aFile),
                      );
                      const b = records.find(
                        (record: any) =>
                          resolve(record.info.path) === resolve(bFile),
                      );
                      const pending =
                        !state.loading &&
                        a !== undefined &&
                        b !== undefined &&
                        a.info.allMessagesText === a.titleText;
                      if (pending) {
                        pendingAProjectionSeen = true;
                        assert.equal(
                          rows.length,
                          withTitleMatch ? 1 : 0,
                        );
                        assert.ok(
                          !rows.some(
                            (row: any) =>
                              resolve(row.record.info.path) === resolve(aFile),
                          ),
                        );
                        assert.equal(
                          b.info.allMessagesText,
                          b.titleText,
                        );
                        pendingBProjectionSeen = true;
                        if (withTitleMatch) {
                          assert.equal(b.titleText, "secret-b");
                          assert.equal(rows[0].record.info.path, resolve(bFile));
                          assert.equal(selectedPath, resolve(bFile));
                          assert.ok(frame.includes("secret-b"));
                        } else {
                          assert.equal(selectedPath, undefined);
                        }
                        pendingRowsSeen = true;
                        if (scenario === "repeated-reload" && !secondReloadTriggered) {
                          secondReloadTriggered = true;
                          picker.props.onReload(state.scope);
                        } else if (scenario === "user-select" && !userMoved) {
                          userMoved = true;
                          picker.handleInput("\u001b[B");
                        } else if (scenario === "mouse-select" && !mouseClicked) {
                          mouseClicked = true;
                          const y = frame
                            .split("\n")
                            .findIndex((line: string) =>
                              line.includes("secret-b"),
                            );
                          assert.ok(y >= 0);
                          const result = picker.handleMouse({
                            type: "click",
                            button: "left",
                            x: 1,
                            y,
                            screenX: 1,
                            screenY: y,
                            width: 120,
                            height: 40,
                            shift: false,
                            alt: false,
                            ctrl: false,
                          } as never);
                          mouseHandled = result?.handled === true;
                          assert.equal(mouseHandled, true);
                          gateReleased = true;
                          release();
                          stage = 4;
                        } else if (scenario === "query-change" && !queryChanged) {
                          queryChanged = true;
                          picker.handleInput("\u007f");
                        } else if (
                          scenario === "validation-fail" &&
                          !gateReleased
                        ) {
                          failA = true;
                          gateReleased = true;
                          release();
                          stage = 5;
                          const kick = () => {
                            if (stage !== 5) return;
                            pickerTui?.requestRender();
                            setTimeout(kick, 20).unref();
                          };
                          setTimeout(kick, 20).unref();
                        } else if (!gateReleased) {
                          gateReleased = true;
                          release();
                          stage = 4;
                        }
                      }
                    } else if (stage === 4) {
                      if (
                        !state.loading &&
                        rows.some(
                          (row: any) =>
                            resolve(row.record.info.path) === resolve(aFile),
                        ) &&
                        selectedPath ===
                          resolve(
                            scenario === "user-select" ||
                              scenario === "mouse-select" ||
                              scenario === "query-change"
                              ? bFile
                              : aFile,
                          )
                      ) {
                        assert.ok(frame.includes("title-a"));
                        stage = 5;
                        picker.handleInput("\u001b");
                      }
                    } else if (stage === 5) {
                      if (
                        scenario === "validation-fail" &&
                        !failureReloadTriggered
                      ) {
                        if (
                          !state.loading &&
                          rows.length === 1 &&
                          resolve(rows[0].record.info.path) === resolve(bFile) &&
                          selectedPath === resolve(bFile)
                        ) {
                          failureReloadTriggered = true;
                          blockA = false;
                          blockB = false;
                          picker.props.onReload(state.scope);
                        }
                      } else if (
                        scenario === "validation-fail" &&
                        failureReloadTriggered &&
                        !state.loading &&
                        rows.length === 2 &&
                        rows.some(
                          (row: any) =>
                            resolve(row.record.info.path) === resolve(aFile),
                        )
                      ) {
                        assert.equal(selectedPath, resolve(bFile));
                        stage = 6;
                        picker.handleInput("\u001b");
                      }
                    }
                  }, 16);
                },
              };
              pickerTui = tui;
              picker = factory(tui, theme, bindings, done);
              picker.render(120);
              watchdog = setTimeout(() => {
                release();
                picker.handleInput("\u001b");
              }, 10000);
              watchdog.unref();
            }),
        },
      };
      try {
        await runSessions({} as never, ctx as never, "");
        if (watchdog) clearTimeout(watchdog);
        assert.equal(stage, scenario === "validation-fail" ? 6 : 5);
        assert.equal(pendingAProjectionSeen, true);
        assert.equal(pendingRowsSeen, true);
        assert.equal(pendingBProjectionSeen, true);
        assert.equal(gateReleased, true);
        if (scenario === "repeated-reload")
          assert.equal(secondReloadTriggered, true);
        if (scenario === "mouse-select") {
          assert.equal(mouseClicked, true);
          assert.equal(mouseHandled, true);
        }
        if (scenario === "validation-fail")
          assert.equal(failureReloadTriggered, true);
        if (scenario === "verified-before-projection") {
          assert.equal(markHookCalls, 1);
          assert.equal(rowsBeforeProjectionHasA, false);
          assert.equal(selectedBeforeProjection, resolve(bFile));
        }
        assert.equal(
          events.filter((event) => event.kind === "fullTextProjectOpen")
            .length,
          0,
        );
      } finally {
        FullTextStore.prototype.scan = origScan;
        FullTextStore.prototype.verifyCached = origVerify;
        FullTextStore.prototype.markVerified = origMark;
        release();
        stop();
      }
    });
  }
});

test("Full queue replays temporarily omitted remote references and rejects new snapshots", async () => {
  const { FullTextQueue } = await import("../../src/fork/full-text-queue.ts");
  const makeRemote = () => ({
    location: {
      kind: "rclone",
      remote: "nas",
      directory: "queue-remote",
      target: "nas:queue-remote",
    },
    layout: {
      location: {
        kind: "rclone",
        remote: "nas",
        directory: "queue-remote",
        target: "nas:queue-remote",
      },
      jsonlPath: "nas:queue-remote/--project--/x.jsonl",
    },
    summary: {
      version: 1,
      id: "remote-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: null,
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: "x.jsonl", size: 10 },
      companions: [],
    },
  });
  const remoteRecord = (remote: ReturnType<typeof makeRemote>) =>
    ({
      rawId: "remote-id",
      titleText: "Remote",
      info: {
        path: remote.layout.jsonlPath,
        id: "remote-id",
        cwd: "/project",
        messageCount: 1,
        firstMessage: "",
        allMessagesText: "Remote",
      },
      archived: true,
      actionable: true,
      observation:observationFor(remote as unknown as RemoteSessionRef),
    }) as never;
  let scans = 0,
    verified = 0,
    discarded = 0,
    bodyRef: object | undefined,
    passRef: object | undefined;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolveGate) => {
    releaseFirst = resolveGate;
  });
  const queue = new FullTextQueue({
    verifyCached(record) {
      if (bodyRef === fileSnapshot(record.observation)) return true;
      bodyRef = undefined;
      return false;
    },
    async scan(record) {
      scans++;
      if (scans === 1) await firstGate;
      bodyRef = fileSnapshot(record.observation);
      return "remote body";
    },
    markVerified(record) {
      if (bodyRef !== fileSnapshot(record.observation)) return false;
      passRef = fileSnapshot(record.observation);
      return true;
    },
    isCurrent() {
      return true;
    },
    onVerified() {
      verified++;
    },
    discardBody() {
      discarded++;
    },
    onError() {
      assert.fail("unexpected queue error");
    },
  });
  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; i < 1000; i++) {
      if (predicate()) return;
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    assert.fail("timed out waiting for queue state");
  };
  const firstRemote = makeRemote();
  const first = remoteRecord(firstRemote);
  const controller = new AbortController();
  queue.start(1, [first], { complete: false, signal: controller.signal });
  await waitFor(() => scans === 1);
  queue.setRecords([], { complete: false, signal: controller.signal });
  releaseFirst();
  await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  assert.equal(discarded, 0);
  queue.setRecords([first], { complete: false, signal: controller.signal });
  await waitFor(() => verified === 1);
  assert.equal(scans, 1);
  assert.equal(discarded, 0);
  assert.equal(passRef, firstRemote);

  queue.setRecords([], { complete: false, signal: controller.signal });
  await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  assert.equal(discarded, 0);
  assert.equal(passRef, firstRemote);
  queue.setRecords([first], { complete: false, signal: controller.signal });
  await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  assert.equal(verified, 1);
  assert.equal(scans, 1);
  assert.equal(passRef, firstRemote);

  const secondRemote = makeRemote();
  const second = remoteRecord(secondRemote);
  queue.beginRound(2, [second], {
    complete: false,
    signal: controller.signal,
  });
  await waitFor(() => verified === 2);
  assert.equal(scans, 2);
  assert.equal(passRef, secondRemote);
  queue.stop();
});

test("Full queue slices cached hits across yields within the concurrency limit", async () => {
  const { FullTextQueue } = await import("../../src/fork/full-text-queue.ts");
  const makeRecords = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      rawId: `cached-${index}`,
      titleText: "",
      info: {
        path: `/cached/${index}.jsonl`,
        id: `cached-${index}`,
        cwd: "/project",
        messageCount: 1,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: false,
      physicalIdentity: {
        realPath: `/cached/${index}.jsonl`,
        dev: 1,
        ino: index,
        size: 1,
        mtimeMs: 1,
      },
    })) as never[];
  const runSlices = async (
    count: number,
    maxConcurrency: number,
  ): Promise<{ slices: number[]; verifyCalls: number; verified: number }> => {
    const gates: Array<() => void> = [];
    let verifyCalls = 0,
      verified = 0;
    const queue = new FullTextQueue(
      {
        verifyCached() {
          verifyCalls++;
          return true;
        },
        scan: async () => {
          throw new Error("cached hit must not scan");
        },
        markVerified: () => true,
        isCurrent: () => true,
        onVerified() {
          verified++;
        },
        onError() {
          assert.fail("unexpected queue error");
        },
      },
      {
        maxConcurrency,
        yieldTask: () =>
          new Promise<void>((resolveYield) => gates.push(resolveYield)),
      },
    );
    queue.start(1, makeRecords(count), { complete: true });
    assert.equal(verifyCalls, 0);
    const slices: number[] = [];
    while (verified < count) {
      const before = verified;
      const gate = gates.shift();
      assert.ok(gate, `missing yield before slice ${slices.length}`);
      gate();
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      const delta = verified - before;
      slices.push(delta);
      assert.ok(delta <= maxConcurrency, `slice started ${delta}`);
      assert.ok(delta > 0, `slice ${slices.length} started nothing`);
    }
    queue.stop();
    return { slices, verifyCalls, verified };
  };

  const all = await runSlices(512, 10);
  assert.equal(all.verifyCalls, 512);
  assert.equal(all.verified, 512);
  assert.equal(all.slices.length, 52);
  assert.ok(all.slices.every((count) => count <= 10));
  assert.deepEqual(all.slices.slice(0, 51), Array(51).fill(10));
  assert.deepEqual(all.slices.slice(51), [2]);

  const bounded = await runSlices(10, 3);
  assert.equal(bounded.verifyCalls, 10);
  assert.equal(bounded.verified, 10);
  assert.deepEqual(bounded.slices, [3, 3, 3, 1]);
});

test("Full queue bounds slices and concurrency while async cached verification resolves", async () => {
  const { FullTextQueue } = await import("../../src/fork/full-text-queue.ts");
  const records = Array.from({ length: 25 }, (_, index) => ({
    rawId: `async-cached-${index}`,
    titleText: "",
    info: {
      path: `/async-cached/${index}.jsonl`,
      id: `async-cached-${index}`,
      cwd: "/project",
      messageCount: 1,
      firstMessage: "",
      allMessagesText: "",
    },
    archived: false,
    physicalIdentity: {
      realPath: `/async-cached/${index}.jsonl`,
      dev: 1,
      ino: index,
      size: 1,
      mtimeMs: 1,
    },
  })) as never[];
  const yieldGates: Array<() => void> = [];
  const verifyGates: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;
  let verifyCalls = 0;
  let verified = 0;
  const queue = new FullTextQueue(
    {
      verifyCached() {
        verifyCalls++;
        active++;
        maxActive = Math.max(maxActive, active);
        return new Promise<boolean>((resolveVerify) => {
          verifyGates.push(() => {
            active--;
            resolveVerify(true);
          });
        });
      },
      scan: async () => {
        throw new Error("async cached hit must not scan");
      },
      markVerified: () => true,
      isCurrent: () => true,
      onVerified() {
        verified++;
      },
      onError() {
        assert.fail("unexpected queue error");
      },
    },
    {
      maxConcurrency: 4,
      yieldTask: () =>
        new Promise<void>((resolveYield) => yieldGates.push(resolveYield)),
    },
  );
  queue.start(1, records, { complete: true });
  const slices: number[] = [];
  while (verified < records.length) {
    const before = verifyCalls;
    const yieldGate = yieldGates.shift();
    assert.ok(yieldGate, `missing yield before slice ${slices.length}`);
    yieldGate();
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    const delta = verifyCalls - before;
    slices.push(delta);
    assert.ok(delta > 0 && delta <= 4, `slice started ${delta}`);
    const gates = verifyGates.splice(0, verifyGates.length);
    assert.equal(gates.length, delta);
    for (const gate of gates) gate();
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  }
  queue.stop();
  assert.equal(verifyCalls, 25);
  assert.equal(verified, 25);
  assert.equal(maxActive, 4);
  assert.deepEqual(slices, [4, 4, 4, 4, 4, 4, 1]);
});

test("Full queue ignores late old verification completion after a newer same-fingerprint reference passes", async () => {
  const { FullTextQueue } = await import("../../src/fork/full-text-queue.ts");
  const makeRemote = () =>
    ({
    location: {
      kind: "rclone",
      remote: "nas",
      directory: "queue-replace-remote",
      target: "nas:queue-replace-remote",
    },
    layout: {
      location: {
        kind: "rclone",
        remote: "nas",
        directory: "queue-replace-remote",
        target: "nas:queue-replace-remote",
      },
      jsonlPath: "nas:queue-replace-remote/--project--/x.jsonl",
    },
    summary: {
      version: 1,
      id: "remote-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: null,
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: "x.jsonl", size: 10 },
      companions: [],
    },
  }) as unknown as NonNullable<
    RemoteSessionRef
  >;
  const remoteRecord = (remote: ReturnType<typeof makeRemote>) =>
    ({
      rawId: "remote-id",
      titleText: "Remote",
      info: {
        path: remote.layout.jsonlPath,
        id: "remote-id",
        cwd: "/project",
        messageCount: 1,
        firstMessage: "",
        allMessagesText: "Remote",
      },
      archived: true,
      actionable: true,
      observation:observationFor(remote as unknown as RemoteSessionRef),
    }) as never;
  const waitFor = async (predicate: () => boolean) => {
    for (let index = 0; index < 1000; index++) {
      if (predicate()) return;
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    assert.fail("timed out waiting for queue state");
  };

  for (const outcome of ["success", "failure"] as const) {
    const oldRemote = makeRemote();
    const newRemote = makeRemote();
    const oldRecord = remoteRecord(oldRemote);
    const newRecord = remoteRecord(newRemote);
    let currentRemote: object = oldRemote;
    let oldStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    let finishOld!: () => void;
    const oldGate = new Promise<boolean>((resolve, reject) => {
      finishOld =
        outcome === "success"
          ? () => resolve(true)
          : () => reject(new Error("old verification failed"));
    });
    let oldVerifyCalls = 0;
    let newVerifyCalls = 0;
    let scans = 0;
    let verified = 0;
    let errors = 0;
    let failed = 0;
    let passRef: object | undefined;
    const queue = new FullTextQueue({
      verifyCached(record) {
        if (fileSnapshot(record.observation) === oldRemote) {
          oldVerifyCalls++;
          oldStarted();
          return oldGate;
        }
        newVerifyCalls++;
        return false;
      },
      async scan(record) {
        if (fileSnapshot(record.observation) !== newRemote)
          throw new Error("superseded verification task must not scan");
        scans++;
        return "new remote body";
      },
      markVerified(record) {
        if (fileSnapshot(record.observation) !== newRemote) return false;
        passRef = newRemote;
        return true;
      },
      isCurrent(record) {
        return fileSnapshot(record.observation) === currentRemote;
      },
      onVerified(record) {
        if (fileSnapshot(record.observation) === newRemote) verified++;
      },
      onFailed() {
        failed++;
      },
      onError() {
        errors++;
      },
    });
    queue.start(1, [oldRecord], { complete: false });
    await started;
    currentRemote = newRemote;
    queue.setRecords([newRecord], { complete: false });
    await waitFor(() => verified === 1);
    assert.equal(scans, 1);
    assert.equal(passRef, newRemote);

    finishOld();
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    assert.equal(oldVerifyCalls, 1);
    assert.equal(newVerifyCalls, 1);
    assert.equal(scans, 1);
    assert.equal(verified, 1);
    assert.equal(errors, 0);
    assert.equal(failed, 0);
    assert.equal(passRef, newRemote);

    queue.setRecords([newRecord], { complete: false });
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    assert.equal(scans, 1);
    assert.equal(verified, 1);
    assert.equal(errors, 0);
    queue.stop();
  }
});
