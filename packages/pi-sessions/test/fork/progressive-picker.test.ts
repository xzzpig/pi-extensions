import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { runSessions } from "../../src/commands.ts";
import { cwdDirName } from "../../src/paths.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { readSdkHeaderId } from "../../src/fork/safe-read.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";

test("mounted first render precedes scanning and a host frame shows an intermediate batch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "progress-picker-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let scans = 0;
  let firstRenderScans = -1;
  let intermediate = "";
  let loadSignal: AbortSignal | undefined;
  const originalLoad = SessionCatalog.prototype.load;
  SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
    loadSignal = options.signal;
    return originalLoad.call(this, scope, cwd, options);
  };
  const stop = setReadProbe((event) => {
    if (event.kind === "scan") scans++;
  });
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    for (let i = 0; i < 40; i++) {
      writeFileSync(
        join(base, `${i.toString().padStart(2, "0")}.jsonl`),
        JSON.stringify({
          type: "session",
          version: 3,
          id: `id-${i}`,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) +
          "\n" +
          JSON.stringify({
            type: "message",
            id: `m-${i}`,
            message: { role: "user", content: `visible-${i}` },
          }) +
          "\n",
      );
    }
    const theme = {
      fg: (_: string, text: string) => text,
      bg: (_: string, text: string) => text,
      bold: (text: string) => text,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        action === "tui.select.cancel" && data === "\u001b",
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
              render(width: number): string[];
              handleInput(data: string): void;
            };
            let scheduled = false;
            const tui = {
              requestRender() {
                if (scheduled) return;
                scheduled = true;
                setTimeout(() => {
                  scheduled = false;
                  const frame = picker.render(120).join("\n");
                  if (frame.includes("32/40") && frame.includes("visible-")) {
                    intermediate = frame;
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            firstRenderScans = scans;
            picker.render(120);
            setTimeout(() => {
              if (!intermediate) picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(firstRenderScans, 0);
    assert.match(intermediate, /32\/40/);
    assert.equal(loadSignal?.aborted, true);
    assert.ok(
      scans < 40,
      "cancellation at the intermediate frame must stop the remaining scans",
    );
  } finally {
    SessionCatalog.prototype.load = originalLoad;
    stop();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("intermediate mounted rows are selectable before final batch while Esc still cancels", async () => {
  let selectedChanged = false;
  const dir = mkdtempSync(join(tmpdir(), "progress-picker-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let scans = 0;
  let firstRenderScans = -1;
  let intermediate = "";
  let loadSignal: AbortSignal | undefined;
  const originalLoad = SessionCatalog.prototype.load;
  SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
    loadSignal = options.signal;
    return originalLoad.call(this, scope, cwd, options);
  };
  const stop = setReadProbe((event) => {
    if (event.kind === "scan") scans++;
  });
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    for (let i = 0; i < 40; i++) {
      writeFileSync(
        join(base, `${i.toString().padStart(2, "0")}.jsonl`),
        JSON.stringify({
          type: "session",
          version: 3,
          id: `id-${i}`,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) +
          "\n" +
          JSON.stringify({
            type: "message",
            id: `m-${i}`,
            message: { role: "user", content: `visible-${i}` },
          }) +
          "\n",
      );
    }
    const theme = {
      fg: (_: string, text: string) => text,
      bg: (_: string, text: string) => text,
      bold: (text: string) => text,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        (action === "tui.select.cancel" && data === "\u001b") ||
        (action === "tui.select.down" && data === "\u001b[B") ||
        (action === "tui.select.up" && data === "\u001b[A"),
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
              render(width: number): string[];
              handleInput(data: string): void;
            };
            let scheduled = false;
            const tui = {
              requestRender() {
                if (scheduled) return;
                scheduled = true;
                setTimeout(() => {
                  scheduled = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    !intermediate &&
                    frame.includes("32/40") &&
                    frame.includes("visible-")
                  ) {
                    intermediate = frame;
                    const state = (picker as any).props.state;
                    const before = state.selectedRow()?.record.info.path;
                    picker.handleInput("\u001b[B");
                    let after = state.selectedRow()?.record.info.path;
                    if (after === before) {
                      picker.handleInput("\u001b[B");
                      after = state.selectedRow()?.record.info.path;
                    }
                    if (after === before) {
                      picker.handleInput("\u001b[A");
                      after = state.selectedRow()?.record.info.path;
                    }
                    selectedChanged = Boolean(
                      before && after && after !== before,
                    );
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            firstRenderScans = scans;
            picker.render(120);
            setTimeout(() => {
              if (!intermediate) picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(firstRenderScans, 0);
    assert.match(intermediate, /32\/40/);
    assert.equal(selectedChanged, true);
    assert.equal(loadSignal?.aborted, true);
    assert.ok(
      scans < 40,
      "cancellation at the intermediate frame must stop the remaining scans",
    );
  } finally {
    SessionCatalog.prototype.load = originalLoad;
    stop();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-TUI explicit filters scan only their requested tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "select-filter-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project");
    for (const tree of ["sessions", "sessions-archive"]) {
      const base = join(dir, tree, slug);
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "x.jsonl"),
        JSON.stringify({
          type: "session",
          version: 3,
          id: tree,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) + "\n",
      );
    }
    const events: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "scan") events.push(e.path);
    });
    const ctx = {
      mode: "print",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: { notify() {}, select: async () => undefined },
    } as unknown as ExtensionCommandContext;
    try {
      await runSessions({} as ExtensionAPI, ctx, "active");
      assert.equal(events.length, 1);
      assert.ok(events[0]?.includes("/sessions/"));
      events.length = 0;
      await runSessions({} as ExtensionAPI, ctx, "archived");
      assert.equal(events.length, 1);
      assert.ok(events[0]?.includes("/sessions-archive/"));
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scope switch aborts the old request before loading the new scope", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts");
  const dir = mkdtempSync(join(tmpdir(), "scope-cancel-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const original = SessionCatalog.prototype.load;
  const signals: AbortSignal[] = [];
  SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
    if (options.signal) signals.push(options.signal);
    return original.call(this, scope, cwd, options);
  };
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    for (let i = 0; i < 40; i++)
      writeFileSync(
        join(base, `${i.toString().padStart(2, "0")}.jsonl`),
        JSON.stringify({
          type: "session",
          version: 3,
          id: `id-${i}`,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) +
          "\n" +
          JSON.stringify({
            type: "message",
            id: `m-${i}`,
            message: { role: "user", content: `text-${i}` },
          }) +
          "\n",
      );
    const theme = {
      fg: (_: string, s: string) => s,
      bg: (_: string, s: string) => s,
      bold: (s: string) => s,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        (action === "tui.input.tab" && data === "\t") ||
        (action === "tui.select.cancel" && data === "\u001b"),
    };
    let switched = false;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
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
                  if (!switched && frame.includes("32/40")) {
                    switched = true;
                    picker.handleInput("\t");
                  } else if (
                    switched &&
                    signals.length >= 2 &&
                    !frame.includes("Loading")
                  ) {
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
    assert.equal(switched, true);
    assert.ok(signals.length >= 2);
    assert.equal(signals[0]?.aborted, true);
  } finally {
    SessionCatalog.prototype.load = original;
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real Title picker warns and performs no discovery for overlapping roots", async () => {
  const { symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "title-root-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    mkdirSync(join(dir, "sessions-archive"));
    symlinkSync(join(dir, "sessions-archive"), join(dir, "sessions"));
    const events: string[] = [];
    const notices: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "readdir" || e.kind === "scan") events.push(e.path);
    });
    const theme = {
      fg: (_: string, s: string) => s,
      bg: (_: string, s: string) => s,
      bold: (s: string) => s,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        action === "tui.select.cancel" && data === "\u001b",
    };
    let picker: {
      render(width: number): string[];
      handleInput(data: string): void;
    };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (message: string) => {
          notices.push(message);
          picker.handleInput("\u001b");
        },
        custom: (factory: Function) =>
          new Promise((done) => {
            picker = factory({ requestRender() {} }, theme, bindings, done);
            picker.render(80);
          }),
      },
    } as unknown as ExtensionCommandContext;
    try {
      await runSessions({} as ExtensionAPI, ctx, "");
      assert.ok(notices.some((s) => s.includes("overlap")));
      assert.deepEqual(events, []);
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filter switch loads the archive tree only when requested", async () => {
  const dir = mkdtempSync(join(tmpdir(), "filter-toggle-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project");
    for (const tree of ["sessions", "sessions-archive"]) {
      const base = join(dir, tree, slug);
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "x.jsonl"),
        JSON.stringify({
          type: "session",
          version: 3,
          id: tree,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) + "\n",
      );
    }
    const events: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "scan") events.push(e.path);
    });
    const theme = {
      fg: (_: string, s: string) => s,
      bg: (_: string, s: string) => s,
      bold: (s: string) => s,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        action === "tui.select.cancel" && data === "\u001b",
    };
    let toggled = false;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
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
                  if (!frame.includes("Loading") && events.length && !toggled) {
                    assert.equal(
                      events.filter((p) => p.includes("sessions-archive"))
                        .length,
                      0,
                    );
                    toggled = true;
                    picker.handleInput("\u0014");
                  } else if (
                    toggled &&
                    events.some((p) => p.includes("sessions-archive")) &&
                    !frame.includes("Loading")
                  )
                    picker.handleInput("\u001b");
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    } as unknown as ExtensionCommandContext;
    try {
      await runSessions({} as ExtensionAPI, ctx, "");
      assert.equal(toggled, true);
      assert.equal(
        events.filter((p) => p.includes("sessions-archive")).length,
        1,
      );
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a picker refuses rename and delete before prompting when a published alias retargets", async () => {
  const { symlinkSync, unlinkSync, readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "picker-retarget-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions");
    for (const [slug, id] of [
      ["A", "one"],
      ["B", "two"],
    ]) {
      const base = join(root, slug);
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "x.jsonl"),
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) + "\n",
      );
    }
    const pathA = join(root, "A", "x.jsonl"),
      pathB = join(root, "B", "x.jsonl"),
      alias = join(root, cwdDirName("/project"));
    symlinkSync(join(root, "A"), alias);
    const beforeA = readFileSync(pathA, "utf8"),
      beforeB = readFileSync(pathB, "utf8"),
      notices: string[] = [];
    const theme = {
      fg: (_: string, s: string) => s,
      bg: (_: string, s: string) => s,
      bold: (s: string) => s,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        (action === "tui.select.cancel" && data === "\u001b") ||
        (action === "app.session.rename" && data === "\u0012") ||
        (action === "app.session.delete" && data === "\u0004"),
    };
    let attempted = false;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    frame.includes("(no messages)")
                  ) {
                    attempted = true;
                    unlinkSync(alias);
                    symlinkSync(join(root, "B"), alias);
                    picker.handleInput("\u0012");
                    picker.handleInput("\u0004");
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
    assert.equal(
      notices.filter((x) => x.includes("Invalid session destination")).length,
      2,
    );
    assert.equal(readFileSync(pathA, "utf8"), beforeA);
    assert.equal(readFileSync(pathB, "utf8"), beforeB);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a picker refuses actions when a published alias becomes a self-link before prompting", async () => {
  const { symlinkSync, unlinkSync, readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "picker-retarget-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions");
    for (const [slug, id] of [
      ["A", "one"],
      ["B", "two"],
    ]) {
      const base = join(root, slug);
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "x.jsonl"),
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) + "\n",
      );
    }
    const pathA = join(root, "A", "x.jsonl"),
      pathB = join(root, "B", "x.jsonl"),
      alias = join(root, cwdDirName("/project"));
    symlinkSync(join(root, "A"), alias);
    const beforeA = readFileSync(pathA, "utf8"),
      beforeB = readFileSync(pathB, "utf8"),
      notices: string[] = [];
    const theme = {
      fg: (_: string, s: string) => s,
      bg: (_: string, s: string) => s,
      bold: (s: string) => s,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        (action === "tui.select.cancel" && data === "\u001b") ||
        (action === "app.session.rename" && data === "\u0012") ||
        (action === "app.session.delete" && data === "\u0004"),
    };
    let attempted = false;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    frame.includes("(no messages)")
                  ) {
                    attempted = true;
                    unlinkSync(alias);
                    symlinkSync(alias, alias);
                    picker.handleInput("\u0012");
                    picker.handleInput("\u0004");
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
    assert.equal(
      notices.filter((x) => x.includes("Invalid session destination")).length,
      2,
    );
    assert.equal(readFileSync(pathA, "utf8"), beforeA);
    assert.equal(readFileSync(pathB, "utf8"), beforeB);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real picker confirmation uses disk plan and notification reflects post-confirmation changes", async () => {
  const { unlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "picker-plan-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    const parent = join(base, "a-parent.jsonl"),
      child = join(base, "b-child.jsonl");
    const write = (path: string, id: string, parentPath?: string) =>
      writeFileSync(
        path,
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
          ...(parentPath ? { parentSession: parentPath } : {}),
        }) +
          "\n" +
          JSON.stringify({
            type: "message",
            id: `m-${id}`,
            message: { role: "user", content: id },
          }) +
          "\n",
      );
    write(parent, "parent");
    write(child, "child", parent);
    const notices: string[] = [],
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      };
    const bindings = {
      matches: (data: string, action: string) =>
        (action === "tui.select.cancel" && data === "\u001b") ||
        (action === "app.session.delete" && data === "\u0004") ||
        (action === "tui.select.confirm" && data === "\r"),
    };
    let stage = 0,
      prompt = "";
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("parent")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0004");
                  } else if (
                    stage === 1 &&
                    frame.includes("Delete 2 sessions?")
                  ) {
                    stage = 2;
                    prompt = frame;
                    unlinkSync(child);
                    picker.handleInput("\r");
                  } else if (
                    stage === 2 &&
                    notices.some((n) => n.startsWith("Deleted"))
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.match(prompt, /Delete 2 sessions\?/);
    assert.ok(notices.includes("Deleted 1 session"));
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deferred confirmation rechecks overlapping roots before arming pending", async () => {
  const { symlinkSync } = await import("node:fs"),
    { readPending } = await import("../../src/state.ts");
  const dir = mkdtempSync(join(tmpdir(), "deferred-root-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const liveRoot = join(dir, "sessions"),
      base = join(liveRoot, cwdDirName("/project")),
      file = join(base, "x.jsonl");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n",
    );
    const notices: string[] = [],
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      };
    const bindings = {
      matches: (data: string, action: string) =>
        (action === "tui.select.cancel" && data === "\u001b") ||
        (action === "tui.select.confirm" && data === "\r"),
    };
    let stage = 0;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => file, getSessionId: () => "id" },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0001");
                  } else if (stage === 1 && frame.includes("when it closes")) {
                    stage = 2;
                    symlinkSync(liveRoot, join(dir, "sessions-archive"));
                    picker.handleInput("\r");
                  } else if (
                    stage === 2 &&
                    notices.some((n) => n.includes("overlap"))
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(stage, 3);
    assert.deepEqual(readPending(), {});
    assert.ok(notices.some((n) => n.includes("overlap")));
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real disk confirmation tolerates a FIFO replacement after sibling stat", async () => {
  const { spawnSync } = await import("node:child_process"),
    { renameSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "confirm-fifo-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    const parent = join(base, "a.jsonl"),
      child = join(base, "b.jsonl");
    for (const [p, id] of [
      [parent, "parent"],
      [child, "child"],
    ])
      writeFileSync(
        p,
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
          ...(p === child ? { parentSession: parent } : {}),
        }) +
          "\n" +
          JSON.stringify({
            type: "message",
            id: `m-${id}`,
            message: { role: "user", content: id },
          }) +
          "\n",
      );
    const events: string[] = [];
    let armed = false,
      swapped = false,
      prompt = "";
    const stopRead = setReadProbe((e) => {
      if (swapped && e.path === child && e.kind === "header")
        events.push(e.kind);
    });
    const stopGuard = setGuardProbe((e) => {
      if (
        armed &&
        !swapped &&
        e.kind === "header-before-open" &&
        e.path === child
      ) {
        swapped = true;
        renameSync(child, `${child}.saved`);
        assert.equal(spawnSync("mkfifo", [child]).status, 0);
      }
    });
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          a === "tui.select.cancel" && d === "\u001b",
      };
    let stage = 0;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("parent")
                  ) {
                    stage = 1;
                    armed = true;
                    picker.handleInput("\u0001");
                  } else if (
                    stage === 1 &&
                    frame.includes("Archive 1 session?")
                  ) {
                    stage = 2;
                    prompt = frame;
                    picker.handleInput("\u001b");
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => {
              picker.handleInput("\u001b");
              picker.handleInput("\u001b");
            }, 5000).unref();
          }),
      },
    } as unknown as ExtensionCommandContext;
    try {
      await runSessions({} as ExtensionAPI, ctx, "");
      assert.equal(swapped, true);
      assert.match(prompt, /Archive 1 session/);
      assert.deepEqual(events, []);
    } finally {
      stopGuard();
      stopRead();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real confirmation rejects an ancestor retarget during guarded planning", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { symlinkSync, unlinkSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "confirm-retarget-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "real"),
      foreign = join(dir, "sessions-archive", "foreign"),
      alias = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(live, { recursive: true });
    mkdirSync(foreign, { recursive: true });
    symlinkSync(live, alias);
    for (const [base, id] of [
      [live, "live"],
      [foreign, "foreign"],
    ])
      writeFileSync(
        join(base, "x.jsonl"),
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) + "\n",
      );
    let armed = false,
      swapped = false,
      stage = 0,
      foreignReads = 0;
    const target = fs.statSync(join(foreign, "x.jsonl")),
      originalRead = fs.readSync,
      originalReadFile = fs.readFileSync;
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
    const notices: string[] = [];
    const stopGuard = setGuardProbe((e) => {
      if (
        armed &&
        !swapped &&
        e.kind === "directory-before-open" &&
        e.path === alias
      ) {
        swapped = true;
        unlinkSync(alias);
        symlinkSync(foreign, alias);
      }
    });
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          a === "tui.select.cancel" && d === "\u001b",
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    armed = true;
                    picker.handleInput("\u0001");
                  } else if (
                    stage === 1 &&
                    notices.some((m) =>
                      m.includes("Invalid session destination"),
                    )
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
    } as unknown as ExtensionCommandContext;
    try {
      await runSessions({} as ExtensionAPI, ctx, "");
      assert.equal(swapped, true);
      assert.equal(stage, 2);
      assert.ok(notices.some((m) => m.includes("Invalid session destination")));
      assert.equal(foreignReads, 0);
    } finally {
      stopGuard();
      fs.readSync = originalRead;
      fs.readFileSync = originalReadFile;
      syncBuiltinESMExports();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real picker defers archive when current session is selected through a directory alias", async () => {
  const { symlinkSync } = await import("node:fs"),
    { readPending } = await import("../../src/state.ts");
  const dir = mkdtempSync(join(tmpdir(), "picker-alias-current-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "real"),
      alias = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(live, { recursive: true });
    symlinkSync(live, alias);
    const file = join(live, "x.jsonl");
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n",
    );
    const notices: string[] = [],
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "tui.select.confirm" && d === "\r"),
      };
    let stage = 0;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => file, getSessionId: () => "id" },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0001");
                  } else if (stage === 1 && frame.includes("when it closes")) {
                    stage = 2;
                    picker.handleInput("\r");
                  } else if (
                    stage === 2 &&
                    notices.some((m) => m.includes("will be archived"))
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(stage, 3);
    assert.ok(readPending().id);
    assert.equal((await import("node:fs")).existsSync(file), true);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("picker refuses a file-level symlink before archive or delete confirmation", async () => {
  const { symlinkSync, readFileSync } = await import("node:fs"),
    { readPending } = await import("../../src/state.ts");
  const dir = mkdtempSync(join(tmpdir(), "picker-file-link-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const target = join(dir, "sessions", "real", "x.jsonl"),
      alias = join(dir, "sessions", cwdDirName("/project"), "alias.jsonl");
    mkdirSync((await import("node:path")).dirname(target), { recursive: true });
    mkdirSync((await import("node:path")).dirname(alias), { recursive: true });
    writeFileSync(
      target,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n",
    );
    symlinkSync(target, alias);
    const before = readFileSync(target, "utf8");
    const notices: string[] = [],
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "app.session.delete" && d === "\u0004"),
      };
    let attempted = false;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    frame.includes("(no messages)")
                  ) {
                    attempted = true;
                    picker.handleInput("\u0001");
                    picker.handleInput("\u0004");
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
    assert.equal(
      notices.filter((m) => m.includes("Invalid session destination")).length,
      2,
    );
    assert.deepEqual(readPending(), {});
    assert.equal(readFileSync(target, "utf8"), before);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archived picker reports an occupied non-twin target without prompting or switching", async () => {
  const { readFileSync } = await import("node:fs"),
    { dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "picker-occupied-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archived = join(dir, "sessions-archive", slug, "x.jsonl");
    for (const [file, id] of [
      [live, "live"],
      [archived, "archive"],
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
        }) + "\n",
      );
    }
    const beforeLive = readFileSync(live, "utf8"),
      beforeArchive = readFileSync(archived, "utf8"),
      notices: string[] = [],
      switched: string[] = [];
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "tui.select.confirm" && d === "\r"),
      };
    let attempted = false;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      switchSession: async (p: string) => {
        switched.push(p);
        return { cancelled: false };
      },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    frame.includes("[archived]")
                  ) {
                    attempted = true;
                    picker.handleInput("\u0001");
                    picker.handleInput("\r");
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
    await runSessions({} as ExtensionAPI, ctx, "archived");
    assert.equal(attempted, true);
    assert.ok(notices.includes("A live copy already exists"));
    assert.ok(
      notices.some((notice) => notice.includes("different live session")),
    );
    assert.deepEqual(switched, []);
    assert.equal(readFileSync(live, "utf8"), beforeLive);
    assert.equal(readFileSync(archived, "utf8"), beforeArchive);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session replaced with a symlink after confirmation reports invalid destination", async () => {
  const { renameSync, symlinkSync, readFileSync } = await import("node:fs"),
    { dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "picker-replace-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl"),
      other = join(dir, "sessions", "other", "x.jsonl");
    for (const [path, id] of [
      [file, "id"],
      [other, "other"],
    ]) {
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
    const before = readFileSync(other, "utf8"),
      notices: string[] = [],
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "tui.select.confirm" && d === "\r") ||
          (a === "app.session.delete" && d === "\u0004"),
      };
    let stage = 0;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0004");
                  } else if (
                    stage === 1 &&
                    frame.includes("Delete 1 session?")
                  ) {
                    stage = 2;
                    renameSync(file, `${file}.saved`);
                    symlinkSync(other, file);
                    picker.handleInput("\r");
                  } else if (stage === 2 && notices.length) {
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(stage, 3);
    assert.ok(notices.includes("Invalid session destination"));
    assert.equal(readFileSync(other, "utf8"), before);
    assert.equal((await import("node:fs")).existsSync(`${file}.saved`), true);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("picker confirms and deletes both physical twins reached through a directory alias", async () => {
  const { symlinkSync, existsSync } = await import("node:fs"),
    { dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "picker-alias-twins-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "real", "x.jsonl"),
      archived = join(dir, "sessions-archive", "real", "x.jsonl"),
      alias = join(dir, "sessions", cwdDirName("/project"));
    for (const file of [live, archived]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          type: "session",
          version: 3,
          id: "same",
          cwd: "/project",
          timestamp: "2025-01-01",
        }) + "\n",
      );
    }
    symlinkSync(dirname(live), alias);
    const notices: string[] = [],
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "tui.select.confirm" && d === "\r") ||
          (a === "app.session.delete" && d === "\u0004"),
      };
    let stage = 0,
      prompt = "";
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0004");
                  } else if (
                    stage === 1 &&
                    frame.includes("Delete 2 sessions?")
                  ) {
                    stage = 2;
                    prompt = frame;
                    picker.handleInput("\r");
                  } else if (
                    stage === 2 &&
                    notices.some((m) => m.startsWith("Deleted"))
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(stage, 3);
    assert.match(prompt, /Delete 2 sessions/);
    assert.ok(notices.includes("Deleted 2 sessions"));
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(archived), false);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("picker confirms two hard-linked twins and excludes transcript companion from count", async () => {
  const { symlinkSync, existsSync, linkSync } = await import("node:fs"),
    { dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "picker-alias-twins-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "real", "x.jsonl"),
      archived = join(dir, "sessions-archive", "real", "x.jsonl"),
      alias = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(dirname(live), { recursive: true });
    mkdirSync(dirname(archived), { recursive: true });
    writeFileSync(
      live,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "same",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n",
    );
    linkSync(live, archived);
    const artifacts = join(dirname(live), "subagent-artifacts");
    mkdirSync(artifacts);
    writeFileSync(
      join(artifacts, "r_meta.json"),
      JSON.stringify({ parentSessionId: "x" }),
    );
    writeFileSync(join(artifacts, "r_transcript.jsonl"), "transcript");
    symlinkSync(dirname(live), alias);
    const notices: string[] = [],
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "tui.select.confirm" && d === "\r") ||
          (a === "app.session.delete" && d === "\u0004"),
      };
    let stage = 0,
      prompt = "";
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0004");
                  } else if (
                    stage === 1 &&
                    frame.includes("Delete 2 sessions?")
                  ) {
                    stage = 2;
                    prompt = frame;
                    picker.handleInput("\r");
                  } else if (
                    stage === 2 &&
                    notices.some((m) => m.startsWith("Deleted"))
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(stage, 3);
    assert.match(prompt, /Delete 2 sessions/);
    assert.ok(notices.includes("Deleted 2 sessions"));
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(archived), false);
    assert.equal(existsSync(join(artifacts, "r_transcript.jsonl")), false);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renaming reloads the touched catalog row with its new name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "picker-rename-reload-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    mkdirSync((await import("node:path")).dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n",
    );
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "tui.select.confirm" && d === "\r") ||
          (a === "app.session.rename" && d === "\u0012"),
      };
    let stage = 0;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0012");
                    picker.handleInput("renamed");
                    picker.handleInput("\r");
                  } else if (
                    stage === 1 &&
                    !frame.includes("Loading") &&
                    frame.includes("renamed")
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(stage, 2);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("current session renamed through an alias reloads the SDK-written name", async () => {
  const { symlinkSync } = await import("node:fs"),
    { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const dir = mkdtempSync(join(tmpdir(), "picker-current-rename-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "real"),
      alias = join(dir, "sessions", cwdDirName("/project")),
      file = join(live, "x.jsonl");
    mkdirSync(live, { recursive: true });
    symlinkSync(live, alias);
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n",
    );
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "tui.select.confirm" && d === "\r") ||
          (a === "app.session.rename" && d === "\u0012"),
      };
    let stage = 0;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => file },
      ui: {
        notify() {},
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0012");
                    picker.handleInput("sdk-name");
                    picker.handleInput("\r");
                  } else if (
                    stage === 1 &&
                    !frame.includes("Loading") &&
                    frame.includes("sdk-name")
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
    } as unknown as ExtensionCommandContext;
    const pi = {
      setSessionName: (name: string) =>
        SessionManager.open(file).appendSessionInfo(name),
    } as unknown as ExtensionAPI;
    await runSessions(pi, ctx, "");
    assert.equal(stage, 2);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("picker partial trash reports only the session actually removed", async () => {
  const { setDeleteOpsOverride } = await import("../../src/fork/delete-ops.ts"),
    { existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "picker-partial-trash-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    const parent = join(base, "a.jsonl"),
      child = join(base, "b.jsonl");
    for (const [file, id] of [
      [parent, "parent"],
      [child, "child"],
    ])
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(file === child ? { parentSession: parent } : {}) })}\n${JSON.stringify({ type: "message", id: `m-${id}`, message: { role: "user", content: id } })}\n`,
      );
    const stop = setDeleteOpsOverride({
      trash: (paths) => {
        rmSync(paths[0]!);
        return false;
      },
      remove: () => {
        throw Error("denied");
      },
    });
    try {
      const notices: string[] = [],
        theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, a: string) =>
            (a === "tui.select.cancel" && d === "\u001b") ||
            (a === "tui.select.confirm" && d === "\r") ||
            (a === "app.session.delete" && d === "\u0004"),
        };
      let stage = 0;
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify: (m: string) => notices.push(m),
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
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      frame.includes("parent")
                    ) {
                      stage = 1;
                      picker.handleInput("\u0004");
                    } else if (
                      stage === 1 &&
                      frame.includes("Delete 2 sessions?")
                    ) {
                      stage = 2;
                      picker.handleInput("\r");
                    } else if (
                      stage === 2 &&
                      notices.some((m) => m.startsWith("Deleted"))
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
      } as unknown as ExtensionCommandContext;
      await runSessions({} as ExtensionAPI, ctx, "");
      assert.equal(stage, 3);
      assert.ok(notices.includes("Deleted 1 session (1 failed)"));
      assert.equal(existsSync(parent), false);
      assert.equal(existsSync(child), true);
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("closing the real picker aborts an in-flight archive rebuild before publish or sidecar write", async () => {
  const { sidecarPath } = await import("../../src/fork/archive-sidecar.ts"),
    { existsSync } = await import("node:fs"),
    { dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "picker-abort-rebuild-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const original = SessionCatalog.prototype.load;
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((r) => {
      release = r;
    }),
    entered = new Promise<void>((r) => {
      started = r;
    });
  let signal: AbortSignal | undefined;
  let inFlight = 0;
  SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
    signal = options.signal;
    return original.call(this, scope, cwd, {
      ...options,
      readBlock: async (read) => {
        const n = await read();
        inFlight++;
        if (inFlight === 2) started();
        await gate;
        return n;
      },
    });
  };
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "x".repeat(200000) } })}\n`,
    );
    const second = join(dirname(file), "y.jsonl");
    writeFileSync(
      second,
      `${JSON.stringify({ type: "session", version: 3, id: "id2", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m2", message: { role: "user", content: "y".repeat(200000) } })}\n`,
    );
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    let startsAfterAbort = 0;
    const stop = setReadProbe((e) => {
      if (e.path !== file && e.path !== second) return;
      events.push(e);
      if (e.kind === "readStart" && signal?.aborted) startsAfterAbort++;
    });
    try {
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, a: string) =>
            a === "tui.select.cancel" && d === "\u001b",
        };
      let closed = false;
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify() {},
          custom: (factory: Function) =>
            new Promise((done) => {
              let picker: {
                render(width: number): string[];
                handleInput(data: string): void;
              };
              const tui = {
                requestRender() {
                  setTimeout(() => picker.render(80), 0);
                },
              };
              picker = factory(tui, theme, bindings, (value: unknown) => {
                closed = true;
                done(value);
              });
              picker.render(80);
              void entered.then(() => {
                picker.handleInput("\u001b");
                release();
              });
            }),
        },
      } as unknown as ExtensionCommandContext;
      await runSessions({} as ExtensionAPI, ctx, "archived");
      for (
        let i = 0;
        i < 100 &&
        events.filter((e) => e.kind === "readStart").length !==
          events.filter((e) => e.kind === "readBlock").length;
        i++
      )
        await new Promise((r) => setTimeout(r, 10));
      assert.equal(closed, true);
      assert.equal(signal?.aborted, true);
      assert.equal(existsSync(sidecarPath(file)), false);
      assert.equal(existsSync(sidecarPath(second)), false);
      const starts = events.filter((e) => e.kind === "readStart");
      const blocks = events.filter((e) => e.kind === "readBlock");
      assert.ok(starts.length >= 2);
      assert.equal(blocks.length, starts.length);
      assert.equal(startsAfterAbort, 0);
      assert.equal(new Set(starts.map((e) => e.scanId)).size, 2);
      assert.equal(new Set(starts.map((e) => e.requestId)).size, 1);
    } finally {
      stop();
    }
  } finally {
    SessionCatalog.prototype.load = original;
    release();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("valid archive sidecars yield a host-rendered intermediate frame before cancellation", async () => {
  const { writeSidecar } = await import("../../src/fork/archive-sidecar.ts"),
    { statSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "picker-sidecar-batches-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    for (let i = 0; i < 40; i++) {
      const file = join(base, `${String(i).padStart(2, "0")}.jsonl`),
        id = `id-${i}`;
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: `preview-${i}` } })}\n`,
      );
      const s = statSync(file);
      writeSidecar(file, {
        version: 1,
        id,
        idPresent: true,
        idNegativeZero: false,
        name: null,
        cwd: "/project",
        parentSessionPath: null,
        parentPresent: false,
        firstEntryId: "m",
        firstMessage: `preview-${i}`,
        created: "2025-01-01T00:00:00.000Z",
        modified: "2025-01-01T00:00:00.000Z",
        archivedAt: "2025-01-02T00:00:00.000Z",
        messageCount: 1,
        jsonl: { size: s.size, mtimeMs: s.mtimeMs, dev: s.dev, ino: s.ino },
      });
    }
    clearLiteCache();
    let scans = 0;
    const stop = setReadProbe((e) => {
      if (e.kind === "scan") scans++;
    });
    try {
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, a: string) =>
            a === "tui.select.cancel" && d === "\u001b",
        };
      let frameSeen = "";
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        ui: {
          notify() {},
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
                    if (frame.includes("32/40") && frame.includes("preview-")) {
                      frameSeen = frame;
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
      await runSessions({} as ExtensionAPI, ctx, "archived");
      assert.match(frameSeen, /32\/40/);
      assert.equal(scans, 0);
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real archived picker refuses resume and rename for non-string or missing header IDs", async () => {
  const { rebuildSidecar, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { readFileSync } = await import("node:fs"),
    { dirname } = await import("node:path");
  for (const [name, idPart] of [
    ["true", '"id":true,'],
    ["number", '"id":7,'],
    ["null", '"id":null,'],
    ["missing", ""],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), `picker-id-${name}-`)),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const file = join(
        dir,
        "sessions-archive",
        cwdDirName("/project"),
        "x.jsonl",
      );
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `{"type":"session","version":3,${idPart}"cwd":"/project","timestamp":"2025-01-01"}\n`,
      );
      assert.equal((await rebuildSidecar(file)).status, "written");
      clearLiteCache();
      const side = sidecarPath(file),
        before = readFileSync(file, "utf8"),
        metadata = readFileSync(side, "utf8");
      const notices: string[] = [],
        switched: string[] = [],
        theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, a: string) =>
            (a === "tui.select.cancel" && d === "\u001b") ||
            (a === "tui.select.confirm" && d === "\r") ||
            (a === "app.session.rename" && d === "\u0012"),
        };
      let stage = 0;
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        switchSession: async (p: string) => {
          switched.push(p);
          return { cancelled: false };
        },
        ui: {
          notify: (m: string) => notices.push(m),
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
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      frame.includes("[archived]")
                    ) {
                      stage = 1;
                      picker.handleInput("\u0012");
                      picker.handleInput("new");
                      picker.handleInput("\r");
                      picker.handleInput("\r");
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
      await runSessions({} as ExtensionAPI, ctx, "archived");
      assert.equal(stage, 1);
      assert.ok(notices.some((m) => m.includes("cannot be opened")));
      assert.deepEqual(switched, []);
      assert.equal(readFileSync(file, "utf8"), before);
      assert.equal(readFileSync(side, "utf8"), metadata);
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("real picker can rename and resume SDK-valid long and malformed-prefix headers", async () => {
  const { dirname } = await import("node:path");
  for (const mode of ["long", "prefix", "long-prefix"]) {
    const dir = mkdtempSync(join(tmpdir(), `picker-sdk-${mode}-`)),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
      mkdirSync(dirname(file), { recursive: true });
      const longHeader = mode !== "prefix";
      const prefixed = mode !== "long";
      const header = JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
        ...(longHeader ? { padding: "x".repeat(140_000) } : {}),
      });
      writeFileSync(file, `${prefixed ? "{bad}\n" : ""}${header}\n`);
      const sdkEvents: Extract<ProbeEvent, { kind: "lineSplit" }>[] = [];
      const stopSdk = setReadProbe((event) => {
        if (event.kind === "lineSplit" && event.source === "sdk-header")
          sdkEvents.push(event);
      });
      let headerId: string | undefined;
      try {
        headerId = readSdkHeaderId(file);
      } finally {
        stopSdk();
      }
      assert.equal(headerId, "id", mode);
      assert.ok(sdkEvents.length >= (longHeader ? 2 : 1), mode);
      assert.ok(
        sdkEvents.every((event) => event.checkedChars <= event.decodedChars),
        mode,
      );

      const earlyFile = join(
        dir,
        "sessions",
        cwdDirName("/early-probe"),
        "early.jsonl",
      );
      mkdirSync(dirname(earlyFile), { recursive: true });
      const earlyHeader = (id: string) =>
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/early-probe",
          timestamp: "2025-01-01",
        });
      writeFileSync(
        earlyFile,
        `${earlyHeader("first-id")}\n${earlyHeader("second-id")}\n${JSON.stringify({
          type: "message",
          id: "m",
          message: { role: "user", content: "z".repeat(200_000) },
        })}\n`,
      );
      const earlyEvents: Extract<ProbeEvent, { kind: "lineSplit" }>[] = [];
      const stopEarly = setReadProbe((event) => {
        if (event.kind === "lineSplit" && event.source === "sdk-header")
          earlyEvents.push(event);
      });
      let firstValue: string | undefined;
      try {
        firstValue = readSdkHeaderId(earlyFile);
      } finally {
        stopEarly();
      }
      assert.equal(firstValue, "first-id");
      assert.equal(earlyEvents.length, 1);
      assert.ok(
        earlyEvents[0]!.checkedChars <= earlyEvents[0]!.decodedChars,
      );
      assert.ok(
        earlyEvents.reduce((sum, event) => sum + event.decodedChars, 0) <
          readFileSync(earlyFile, "utf8").length,
      );

      const switched: string[] = [],
        notices: string[] = [],
        theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, a: string) =>
            (a === "tui.select.cancel" && d === "\u001b") ||
            (a === "tui.select.confirm" && d === "\r") ||
            (a === "app.session.rename" && d === "\u0012"),
        };
      let stage = 0;
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        switchSession: async (p: string) => {
          switched.push(p);
          return { cancelled: false };
        },
        ui: {
          notify: (m: string) => notices.push(m),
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
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      frame.includes("(no messages)")
                    ) {
                      stage = 1;
                      picker.handleInput("\u0012");
                      picker.handleInput("new-name");
                      picker.handleInput("\r");
                    } else if (
                      stage === 1 &&
                      !frame.includes("Loading") &&
                      frame.includes("new-name")
                    ) {
                      stage = 2;
                      picker.handleInput("\r");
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
      assert.equal(stage, 2, `${mode}: ${notices.join(", ")}`);
      assert.deepEqual(switched, [file]);
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("real picker retries only its pending sidecar after cycling away and back", async () => {
  const { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { sidecarPath } = await import("../../src/fork/archive-sidecar.ts"),
    { existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "picker-pending-retry-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      base = join(dir, "sessions-archive", slug),
      pending = join(base, "a.jsonl"),
      neighbor = join(base, "b.jsonl"),
      live = join(dir, "sessions", slug, "live.jsonl");
    for (const [file, id] of [
      [pending, "a"],
      [neighbor, "b"],
      [live, "live"],
    ]) {
      mkdirSync((await import("node:path")).dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: `preview-${id}` } })}\n`,
      );
    }
    let fail = true;
    const stopGuard = setGuardProbe((e) => {
      if (fail && e.kind === "sidecar-before-install" && e.path === pending)
        throw Error("injected");
    });
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    let stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          a === "tui.select.cancel" && d === "\u001b",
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
                  if (frame.includes("Loading")) return;
                  if (stage === 0 && frame.includes("preview-live")) {
                    stage = 1;
                    picker.handleInput("\u0014");
                  } else if (
                    stage === 1 &&
                    frame.includes("preview-a") &&
                    frame.includes("preview-b")
                  ) {
                    assert.equal(existsSync(sidecarPath(pending)), false);
                    stage = 2;
                    picker.handleInput("\u0014");
                  } else if (
                    stage === 2 &&
                    frame.includes("preview-live") &&
                    frame.includes("preview-a")
                  ) {
                    stage = 3;
                    picker.handleInput("\u0014");
                  } else if (
                    stage === 3 &&
                    frame.includes("preview-live") &&
                    !frame.includes("preview-a")
                  ) {
                    stage = 4;
                    fail = false;
                    events.length = 0;
                    picker.handleInput("\u0014");
                  } else if (
                    stage === 4 &&
                    frame.includes("preview-a") &&
                    existsSync(sidecarPath(pending))
                  ) {
                    stage = 5;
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
    try {
      await runSessions({} as ExtensionAPI, ctx, "");
      assert.equal(stage, 5);
      assert.deepEqual(
        events.filter((e) => e.kind === "scan").map((e) => e.path),
        [pending],
      );
      assert.equal(events.filter((e) => e.kind === "readdir").length, 0);
    } finally {
      stopGuard();
      stopRead();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Enter revokes shared-inode archive metadata before restore and refuses partial failure", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    unlink = fs.unlinkSync,
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "resume-inode-guard-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      a = join(dir, "sessions-archive", slug, "x.jsonl"),
      b = join(dir, "sessions-archive", "zz-other", "y.jsonl"),
      live = join(dir, "sessions", slug, "x.jsonl");
    mkdirSync((await import("node:path")).dirname(a), { recursive: true });
    mkdirSync((await import("node:path")).dirname(b), { recursive: true });
    writeFileSync(
      a,
      '{"type":"session","version":3,"id":"id","cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    fs.linkSync(a, b);
    assert.equal(rebuildSidecarSync(a).status, "written");
    assert.equal(rebuildSidecarSync(b).status, "written");
    const before = fs.readFileSync(a, "utf8"),
      aSide = sidecarPath(a),
      bSide = sidecarPath(b);
    let switched = false,
      attempted = false;
    const notices: string[] = [];
    const results: import("../../src/fork/mutation-log.ts").MutationResult[] =
      [];
    const { subscribeMutations } = await import(
      "../../src/fork/mutation-events.ts"
    );
    const unsubscribe = subscribeMutations((result) => results.push(result));
    fs.unlinkSync = ((p: import("node:fs").PathLike) => {
      if (
        String(p).includes("/proc/self/fd/") &&
        String(p).endsWith("y.meta.json")
      )
        throw Error("guard denied");
      return unlink(p);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.select.confirm" && d === "\r"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      switchSession: async () => {
        switched = true;
        return { cancelled: false };
      },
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
                    frame.includes("(no messages)")
                  ) {
                    attempted = true;
                    picker.handleInput("\r");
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
    try {
      await runSessions({} as ExtensionAPI, ctx, "archived");
    } finally {
      unsubscribe();
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(attempted, true);
    assert.equal(switched, false);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.performed, true);
    assert.equal(results[0]?.partial, true);
    assert.ok(results[0]?.touched.includes(aSide));
    assert.ok(notices.some((m) => m.includes("denied")));
    assert.equal(fs.existsSync(a), true);
    assert.equal(fs.existsSync(live), false);
    assert.equal(fs.readFileSync(a, "utf8"), before);
    assert.equal(fs.readFileSync(b, "utf8"), before);
    assert.equal(fs.existsSync(aSide), false);
    assert.equal(fs.existsSync(bSide), true);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-TUI missing fd-path capability warns without opening live or legacy archive JSONL", async () => {
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { setHostCapabilities } = await import(
    "../../src/fork/host-capabilities.ts"
  );
  const dir = mkdtempSync(join(tmpdir(), "non-tui-capability-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const files = ["sessions", "sessions-archive"].map((tree) =>
    join(dir, tree, cwdDirName("/project"), "x.jsonl"),
  );
  for (const [i, file] of files.entries()) {
    mkdirSync(
      join(dir, i ? "sessions-archive" : "sessions", cwdDirName("/project")),
      { recursive: true },
    );
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 3,
        id: `id-${i}`,
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n",
    );
  }
  const restoreCapabilities = setHostCapabilities({
    metadata: false,
    jsonl: false,
  });
  const events: string[] = [];
  const stop = setReadProbe((e) => {
    if (e.kind === "scan" || e.kind === "readStart") events.push(e.path);
  });
  const warnings: string[] = [];
  const ctx = {
    mode: "print",
    cwd: "/project",
    sessionManager: { getSessionFile: () => undefined },
    ui: {
      notify: (message: string, level: string) => {
        if (level === "warning") warnings.push(message);
      },
      select: async () => undefined,
    },
  } as unknown as ExtensionCommandContext;
  const mutable = fs.default;
  const originalOpen = mutable.openSync;
  const originalAsyncOpen = fs.promises.open;
  const opens: string[] = [];
  mutable.openSync = ((
    path: import("node:fs").PathLike,
    ...args: unknown[]
  ) => {
    if (files.includes(String(path))) opens.push(String(path));
    return (originalOpen as Function)(path, ...args);
  }) as typeof originalOpen;
  fs.promises.open = (async (
    path: import("node:fs").PathLike,
    ...args: unknown[]
  ) => {
    if (files.includes(String(path))) opens.push(String(path));
    return (originalAsyncOpen as Function)(path, ...args);
  }) as typeof originalAsyncOpen;
  syncBuiltinESMExports();
  try {
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.ok(warnings.length > 0);
    assert.deepEqual(opens, []);
    assert.deepEqual(events, []);
  } finally {
    mutable.openSync = originalOpen;
    fs.promises.open = originalAsyncOpen;
    syncBuiltinESMExports();
    restoreCapabilities();
    stop();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hot all-scope single-batch slugs render an intermediate host frame before cancellation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "multi-slug-frame-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let scans = 0,
    warmScans = -1,
    switched = false,
    intermediate = false;
  const originalLoad = SessionCatalog.prototype.load;
  SessionCatalog.prototype.load = async function (scope, cwd, options = {}) {
    if (scope === "current") {
      await originalLoad.call(this, "all", cwd, {
        sources: ["live"],
        signal: options.signal,
      });
      warmScans = scans;
    }
    return originalLoad.call(this, scope, cwd, options);
  };
  const stop = setReadProbe((e) => {
    if (e.kind === "scan") scans++;
  });
  try {
    for (const name of ["a", "b", "c"]) {
      const base = join(dir, "sessions", name);
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, `${name}.jsonl`),
        JSON.stringify({
          type: "session",
          version: 3,
          id: name,
          cwd: `/${name}`,
          timestamp: "2025-01-01",
        }) +
          "\n" +
          JSON.stringify({
            type: "message",
            id: "m",
            message: { role: "user", content: `visible-${name}` },
          }) +
          "\n",
      );
    }
    const theme = {
      fg: (_: string, s: string) => s,
      bg: (_: string, s: string) => s,
      bold: (s: string) => s,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        (action === "tui.input.tab" && data === "\t") ||
        (action === "tui.select.cancel" && data === "\u001b"),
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
                  if (!switched && !frame.includes("Loading")) {
                    switched = true;
                    picker.handleInput("\t");
                  } else if (
                    switched &&
                    frame.includes("visible-") &&
                    frame.includes("Loading")
                  ) {
                    intermediate = true;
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
    await runSessions({} as ExtensionAPI, ctx, "active");
    assert.equal(intermediate, true);
    assert.equal(warmScans, 3);
    assert.equal(scans, warmScans);
  } finally {
    SessionCatalog.prototype.load = originalLoad;
    stop();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archived rename updates mounted row before delayed reload despite sidecar install failure", async () => {
  const { archiveSessionFile } = await import("../../src/archive.ts");
  const { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "rename-visible-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const original = SessionCatalog.prototype.load;
  let calls = 0,
    release!: () => void,
    stage = 0;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    mkdirSync(join(dir, "sessions", cwdDirName("/project")), {
      recursive: true,
    });
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "m",
          message: { role: "user", content: "title" },
        }) +
        "\n",
    );
    archiveSessionFile(file);
    SessionCatalog.prototype.load = async function (scope, cwd, options = {}) {
      if (++calls > 1) await gate;
      return original.call(this, scope, cwd, options);
    };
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
                  const frame = picker.render(120).join("\n"),
                    records = picker.props.state.records;
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    records.length
                  ) {
                    stage = 1;
                    picker.props.onRename(records[0], "New Name");
                  } else if (stage === 1 && calls > 1) {
                    assert.equal(records[0]?.info.name, "New Name");
                    stage = 2;
                    picker.handleInput("\u001b");
                    release();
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
    } as unknown as ExtensionCommandContext;
    const stop = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && stage > 0)
        throw Error("install denied");
    });
    try {
      await runSessions({} as ExtensionAPI, ctx, "archived");
      assert.equal(stage, 2);
    } finally {
      stop();
    }
  } finally {
    release();
    SessionCatalog.prototype.load = original;
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same picker refreshes warmed hard-link sibling slug after SDK rename", async () => {
  const { linkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "picker-hardlink-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let stage = 0;
  try {
    const a = join(dir, "sessions", cwdDirName("/a"), "a.jsonl"),
      b = join(dir, "sessions", cwdDirName("/b"), "b.jsonl");
    mkdirSync(join(dir, "sessions", cwdDirName("/a")), { recursive: true });
    mkdirSync(join(dir, "sessions", cwdDirName("/b")), { recursive: true });
    writeFileSync(
      a,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "shared",
        cwd: "/a",
        timestamp: "2025-01-01",
      }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "m",
          message: { role: "user", content: "title" },
        }) +
        "\n",
    );
    linkSync(a, b);
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.input.tab" && d === "\t"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/b",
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
                  if (frame.includes("Loading")) return;
                  if (stage === 0 && rows.some((r: any) => r.info.path === b)) {
                    stage = 1;
                    picker.handleInput("\t");
                  } else if (
                    stage === 1 &&
                    rows.some((r: any) => r.info.path === a)
                  ) {
                    stage = 2;
                    picker.props.onRename(
                      rows.find((r: any) => r.info.path === a),
                      "Updated",
                    );
                  } else if (
                    stage === 2 &&
                    rows.some(
                      (r: any) =>
                        r.info.path === a && r.info.name === "Updated",
                    )
                  ) {
                    stage = 3;
                    picker.handleInput("\t");
                  } else if (
                    stage === 3 &&
                    rows.some(
                      (r: any) =>
                        r.info.path === b && r.info.name === "Updated",
                    )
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "active");
    assert.equal(stage, 4);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted Enter refuses a retargeted directory alias and a same-tree JSONL alias without writing", async () => {
  const fs = (await import("node:fs")).default;
  for (const variant of ["directory", "file"] as const) {
    const dir = mkdtempSync(join(tmpdir(), `enter-alias-${variant}-`)),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const live = join(dir, "sessions"),
        slug = join(live, cwdDirName("/project")),
        a = join(live, "A", "x.jsonl"),
        b = join(live, "B", "x.jsonl");
      mkdirSync(join(live, "A"), { recursive: true });
      mkdirSync(join(live, "B"), { recursive: true });
      const header = (id: string) =>
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
        });
      writeFileSync(a, header("a"));
      writeFileSync(b, header("b"));
      if (variant === "directory") fs.symlinkSync(join(live, "A"), slug);
      else {
        mkdirSync(slug);
        fs.symlinkSync(a, join(slug, "alias.jsonl"));
      }
      const beforeA = fs.readFileSync(a, "utf8"),
        beforeB = fs.readFileSync(b, "utf8"),
        notices: string[] = [];
      let switched = false,
        attempted = false;
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "tui.select.confirm" && d === "\r"),
        };
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        switchSession: async () => {
          switched = true;
          return { cancelled: false };
        },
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
                      !attempted &&
                      !frame.includes("Loading") &&
                      picker.props.state.records.length
                    ) {
                      attempted = true;
                      if (variant === "directory") {
                        fs.unlinkSync(slug);
                        fs.symlinkSync(join(live, "B"), slug);
                      }
                      picker.handleInput("\r");
                      setTimeout(() => picker.handleInput("\u001b"), 50);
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
      await runSessions({} as ExtensionAPI, ctx, "active");
      assert.equal(attempted, true);
      assert.equal(switched, false);
      assert.ok(notices.length > 0);
      assert.equal(fs.readFileSync(a, "utf8"), beforeA);
      assert.equal(fs.readFileSync(b, "utf8"), beforeB);
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("cancelled mounted resume records real SDK newline repair and invalidates the scan cache", async () => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
    { subscribeMutations } = await import("../../src/fork/mutation-events.ts"),
    fs = (await import("node:fs")).default;
  const dir = mkdtempSync(join(tmpdir(), "cancel-repair-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    mkdirSync(join(dir, "sessions", cwdDirName("/project")), {
      recursive: true,
    });
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }),
    );
    const results: import("../../src/fork/mutation-log.ts").MutationResult[] =
      [];
    const unsubscribe = subscribeMutations((result) => results.push(result));
    let attempted = false,
      switched = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.select.confirm" && d === "\r"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      switchSession: async (path: string) => {
        switched = true;
        SessionManager.open(path);
        return { cancelled: true };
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
                    !attempted &&
                    !frame.includes("Loading") &&
                    picker.props.state.records.length
                  ) {
                    attempted = true;
                    picker.handleInput("\r");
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
    try {
      await runSessions({} as ExtensionAPI, ctx, "active");
    } finally {
      unsubscribe();
    }
    assert.ok(attempted && switched);
    assert.ok(fs.readFileSync(file, "utf8").endsWith("\n"));
    assert.equal(results.length, 1);
    assert.equal(results[0]?.performed, true);
    assert.equal(results[0]?.mutationUncertain, true);
    assert.ok(results[0]?.touched.includes(file));
    const scans: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "scan") scans.push(e.path);
    });
    try {
      await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      });
      assert.ok(scans.includes(file));
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted archive notice includes moved count and descendant refusal after confirmation", async () => {
  const fs = (await import("node:fs")).default,
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "picker-partial-reason-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project")),
      parent = join(base, "a-parent.jsonl"),
      child = join(base, "b-child.jsonl"),
      outside = join(dir, "outside.jsonl");
    mkdirSync(base, { recursive: true });
    const header = (id: string, extra: object = {}) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
        ...extra,
      });
    writeFileSync(parent, `${header("parent")}\n`);
    writeFileSync(child, `${header("child", { parentSession: parent })}\n`);
    writeFileSync(outside, "outside");
    const notices: string[] = [];
    let stage = 0;
    const stop = setGuardProbe((e) => {
      if (e.kind === "before-move" && e.path === parent) {
        fs.unlinkSync(child);
        fs.symlinkSync(outside, child);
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
          (k === "app.session.archive" && d === "\u0001") ||
          (k === "tui.select.confirm" && d === "\r"),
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
                    picker.handleInput("\u0001");
                  } else if (
                    stage === 1 &&
                    frame.includes("Archive 2 sessions?")
                  ) {
                    stage = 2;
                    picker.handleInput("\r");
                  } else if (
                    stage === 2 &&
                    notices.some((m) =>
                      /Archived 1 sessions;.*invalid session destination/.test(
                        m,
                      ),
                    )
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
    } as unknown as ExtensionCommandContext;
    try {
      await runSessions({} as ExtensionAPI, ctx, "active");
      assert.equal(stage, 3);
      assert.equal(fs.existsSync(parent), false);
      assert.equal(fs.readFileSync(outside, "utf8"), "outside");
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive and delete on a visible loading row both tell the user to wait", async () => {
  const fs = (await import("node:fs")).default;
  const dir = mkdtempSync(join(tmpdir(), "loading-action-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    for (let i = 0; i < 40; i++)
      writeFileSync(
        join(base, `${String(i).padStart(2, "0")}.jsonl`),
        `${JSON.stringify({ type: "session", version: 3, id: `id-${i}`, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: `title-${i}` } })}\n`,
      );
    const notices: string[] = [];
    let attempted = false,
      confirmation = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.session.archive" && d === "\u0001") ||
          (k === "app.session.delete" && d === "\u0004"),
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
                    !attempted &&
                    frame.includes("32/40") &&
                    frame.includes("title-")
                  ) {
                    attempted = true;
                    picker.handleInput("\u0001");
                    picker.handleInput("\u0004");
                    const after = picker.render(120).join("\n");
                    confirmation =
                      /Archive \d+ sessions\?|Delete \d+ sessions\?/.test(
                        after,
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "active");
    assert.equal(attempted, true);
    assert.equal(confirmation, false);
    assert.equal(notices.filter((m) => /wait.*loading/i.test(m)).length, 2);
    assert.equal(fs.existsSync(join(dir, "sessions-archive")), false);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a confirmed non-current session replaced by a symlink to current reports invalid destination", async () => {
  const { renameSync, symlinkSync, readFileSync } = await import("node:fs"),
    { dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "picker-replace-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl"),
      other = join(dir, "sessions", "other", "x.jsonl");
    for (const [path, id] of [
      [file, "id"],
      [other, "other"],
    ]) {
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
    const before = readFileSync(other, "utf8"),
      notices: string[] = [],
      theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          (a === "tui.select.cancel" && d === "\u001b") ||
          (a === "tui.select.confirm" && d === "\r") ||
          (a === "app.session.delete" && d === "\u0004"),
      };
    let stage = 0;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => other },
      ui: {
        notify: (m: string) => notices.push(m),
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
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("(no messages)")
                  ) {
                    stage = 1;
                    picker.handleInput("\u0004");
                  } else if (
                    stage === 1 &&
                    frame.includes("Delete 1 session?")
                  ) {
                    stage = 2;
                    renameSync(file, `${file}.saved`);
                    symlinkSync(other, file);
                    picker.handleInput("\r");
                  } else if (stage === 2 && notices.length) {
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.equal(stage, 3);
    assert.ok(notices.includes("Invalid session destination"));
    assert.equal(readFileSync(other, "utf8"), before);
    assert.equal((await import("node:fs")).existsSync(`${file}.saved`), true);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted parent-child tree renders repeatedly without reprobing warm archive metadata", async () => {
  const { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    fs = (await import("node:fs")).default;
  const dir = mkdtempSync(join(tmpdir(), "picker-render-probes-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug),
      live = join(dir, "sessions", slug),
      parent = join(archive, "p.jsonl"),
      child = join(archive, "c.jsonl"),
      twin = join(live, "p.jsonl");
    mkdirSync(archive, { recursive: true });
    mkdirSync(live, { recursive: true });
    const header = (id: string, extra: object = {}) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
        ...extra,
      }) + "\n";
    writeFileSync(parent, header("parent"));
    writeFileSync(child, header("child", { parentSession: parent }));
    writeFileSync(twin, header("different"));
    assert.equal(rebuildSidecarSync(parent).status, "written");
    assert.equal(rebuildSidecarSync(child).status, "written");
    clearLiteCache();
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let doneRenders = false;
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
                    !doneRenders &&
                    !frame.includes("Loading") &&
                    picker.props.state.records.length === 2
                  ) {
                    doneRenders = true;
                    fs.unlinkSync(sidecarPath(parent));
                    const start = events.length;
                    for (let i = 0; i < 5; i++) picker.render(120);
                    assert.equal(
                      events
                        .slice(start)
                        .filter(
                          (e) =>
                            e.kind === "header" ||
                            e.kind === "firstEntry" ||
                            e.kind === "readStart",
                        ).length,
                      0,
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
    } as unknown as ExtensionCommandContext;
    try {
      await runSessions({} as ExtensionAPI, ctx, "archived");
      assert.equal(doneRenders, true);
      assert.equal(
        events.filter((e) => e.kind === "header" && e.path === twin).length,
        1,
      );
      assert.equal(
        events.filter((e) => e.kind === "header" && e.path === parent).length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted picker renames the running session through a different hard-link pathname", async () => {
  const fs = (await import("node:fs")).default,
    dir = mkdtempSync(join(tmpdir(), "picker-current-hardlink-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const selected = join(
        dir,
        "sessions",
        cwdDirName("/project"),
        "selected.jsonl",
      ),
      running = join(dir, "sessions", "other", "running.jsonl");
    mkdirSync(join(dir, "sessions", cwdDirName("/project")), {
      recursive: true,
    });
    mkdirSync(join(dir, "sessions", "other"), { recursive: true });
    writeFileSync(
      running,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    fs.linkSync(running, selected);
    let called = 0,
      stage = 0;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.session.rename" && d === "\u0012") ||
          (k === "tui.select.confirm" && d === "\r"),
      };
    const pi = {
      setSessionName: (name: string) => {
        called++;
        fs.appendFileSync(
          running,
          `${JSON.stringify({ type: "session_info", id: "name", name })}\n`,
        );
      },
    } as unknown as ExtensionAPI;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => running },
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
                    picker.props.state.records.length
                  ) {
                    stage = 1;
                    picker.handleInput("\u0012");
                    picker.handleInput("Updated");
                    picker.handleInput("\r");
                  } else if (stage === 1 && called) {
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
    } as unknown as ExtensionCommandContext;
    await runSessions(pi, ctx, "active");
    assert.equal(stage, 2);
    assert.equal(called, 1);
    assert.match(fs.readFileSync(running, "utf8"), /Updated/);
    assert.match(fs.readFileSync(selected, "utf8"), /Updated/);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted resume refuses an occupant created during restore preflight", async () => {
  const fs = (await import("node:fs")).default,
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "resume-occupant-race-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      archived = join(dir, "sessions-archive", slug, "x.jsonl"),
      target = join(dir, "sessions", slug, "x.jsonl");
    mkdirSync(join(dir, "sessions-archive", slug), { recursive: true });
    mkdirSync(join(dir, "sessions", slug), { recursive: true });
    const header = (id: string) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n";
    writeFileSync(archived, header("archive"));
    const sibling = join(dir, "sessions-archive", "other", "y.jsonl");
    fs.mkdirSync((await import("node:path")).dirname(sibling), {
      recursive: true,
    });
    fs.linkSync(archived, sibling);
    assert.equal(
      rebuildSidecarSync(archived, { archivedAt: "2025-02-01T00:00:00.000Z" })
        .status,
      "written",
    );
    assert.equal(
      rebuildSidecarSync(sibling, { archivedAt: "2025-03-01T00:00:00.000Z" })
        .status,
      "written",
    );
    const before = fs.readFileSync(archived),
      side = sidecarPath(archived),
      sideBefore = fs.readFileSync(side),
      siblingSide = sidecarPath(sibling),
      siblingSideBefore = fs.readFileSync(siblingSide);
    let armed = false,
      inserted = false,
      switched = false;
    const notices: string[] = [];
    const stop = setGuardProbe((e) => {
      if (
        armed &&
        !inserted &&
        e.kind === "directory-before-open" &&
        e.path === join(dir, "sessions-archive", slug)
      ) {
        inserted = true;
        writeFileSync(target, header("other"));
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
          (k === "tui.select.confirm" && d === "\r"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      switchSession: async () => {
        switched = true;
        return { cancelled: false };
      },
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
                    !armed &&
                    !frame.includes("Loading") &&
                    picker.props.state.records.length
                  ) {
                    armed = true;
                    picker.handleInput("\r");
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
    try {
      await runSessions({} as ExtensionAPI, ctx, "archived");
    } finally {
      stop();
    }
    assert.ok(inserted);
    assert.equal(switched, false);
    assert.ok(notices.some((m) => /occupies|refused/i.test(m)));
    assert.deepEqual(fs.readFileSync(archived), before);
    assert.deepEqual(fs.readFileSync(side), sideBefore);
    assert.deepEqual(fs.readFileSync(siblingSide), siblingSideBefore);
    assert.deepEqual(fs.readFileSync(sibling), before);
    assert.equal(fs.readFileSync(target, "utf8"), header("other"));
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("occupied non-twin Enter leaves both shared-inode sidecars byte-identical", async () => {
  const fs = (await import("node:fs")).default,
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "resume-occupied-sidecars-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      a = join(dir, "sessions-archive", slug, "x.jsonl"),
      b = join(dir, "sessions-archive", "other", "y.jsonl"),
      live = join(dir, "sessions", slug, "x.jsonl");
    for (const path of [a, b, live])
      mkdirSync((await import("node:path")).dirname(path), { recursive: true });
    const header = (id: string) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n";
    writeFileSync(a, header("archive"));
    fs.linkSync(a, b);
    writeFileSync(live, header("different"));
    assert.equal(
      rebuildSidecarSync(a, { archivedAt: "2025-02-01T00:00:00.000Z" }).status,
      "written",
    );
    assert.equal(
      rebuildSidecarSync(b, { archivedAt: "2025-03-01T00:00:00.000Z" }).status,
      "written",
    );
    const files = [a, b, live, sidecarPath(a), sidecarPath(b)],
      before = files.map((p) => fs.readFileSync(p)),
      notices: string[] = [];
    let attempted = false,
      switched = false;
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.select.confirm" && d === "\r"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      switchSession: async () => {
        switched = true;
        return { cancelled: false };
      },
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
                    !attempted &&
                    !frame.includes("Loading") &&
                    picker.props.state.records.length
                  ) {
                    attempted = true;
                    picker.handleInput("\r");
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
    await runSessions({} as ExtensionAPI, ctx, "archived");
    assert.ok(attempted);
    assert.equal(switched, false);
    assert.ok(notices.some((m) => /different live session/i.test(m)));
    files.forEach((p, i) => assert.deepEqual(fs.readFileSync(p), before[i]));
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted Enter and rename reject a truthy primitive prepended after publication before any mutation", async () => {
  const fs = (await import("node:fs")).default,
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  for (const operation of ["enter", "rename"] as const) {
    const dir = mkdtempSync(join(tmpdir(), `header-primitive-${operation}-`)),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const slug = cwdDirName("/project"),
        file = join(dir, "sessions-archive", slug, "x.jsonl"),
        live = join(dir, "sessions", slug, "x.jsonl");
      mkdirSync(join(dir, "sessions-archive", slug), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
      assert.equal(rebuildSidecarSync(file).status, "written");
      const side = sidecarPath(file),
        sideBefore = fs.readFileSync(side);
      let attempted = false,
        switched = false,
        changed = "";
      const notices: string[] = [];
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "tui.select.confirm" && d === "\r"),
        };
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        switchSession: async () => {
          switched = true;
          return { cancelled: false };
        },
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
                      !attempted &&
                      !frame.includes("Loading") &&
                      picker.props.state.records.length
                    ) {
                      attempted = true;
                      changed = `true\n${fs.readFileSync(file, "utf8")}`;
                      fs.writeFileSync(file, changed);
                      if (operation === "enter") picker.handleInput("\r");
                      else {
                        picker.props.onRename(
                          picker.props.state.records[0],
                          "New",
                        );
                        picker.handleInput("\u001b");
                      }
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
      await runSessions({} as ExtensionAPI, ctx, "archived");
      assert.ok(attempted);
      assert.equal(switched, false);
      assert.ok(notices.length);
      assert.equal(fs.readFileSync(file, "utf8"), changed);
      assert.deepEqual(fs.readFileSync(side), sideBefore);
      assert.equal(fs.existsSync(live), false);
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("mounted resume refuses a restored root replaced before child move and never switches to it", async () => {
  const fs = (await import("node:fs")).default,
    { archiveSessionFile } = await import("../../src/archive.ts"),
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "resume-root-replaced-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      liveDir = join(dir, "sessions", slug),
      parent = join(liveDir, "a-parent.jsonl"),
      child = join(liveDir, "b-child.jsonl");
    mkdirSync(liveDir, { recursive: true });
    const h = (id: string, extra: object = {}) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
        ...extra,
      }) + "\n";
    writeFileSync(parent, h("parent"));
    writeFileSync(child, h("child", { parentSession: parent }));
    const moved = archiveSessionFile(parent),
      archivedParent = moved.find((p) => p.endsWith("a-parent.jsonl"))!,
      archivedChild = moved.find((p) => p.endsWith("b-child.jsonl"))!;
    const sibling = join(dir, "sessions-archive", "other", "sibling.jsonl");
    fs.mkdirSync((await import("node:path")).dirname(sibling), {
      recursive: true,
    });
    fs.linkSync(archivedParent, sibling);
    assert.equal(
      rebuildSidecarSync(sibling, { archivedAt: "2025-03-01T00:00:00.000Z" })
        .status,
      "written",
    );
    const siblingSide = sidecarPath(sibling),
      siblingSideBefore = fs.readFileSync(siblingSide);
    let armed = false,
      swapped = false,
      switched = false;
    const notices: string[] = [],
      replacement = h("replacement");
    const stop = setGuardProbe((e) => {
      if (
        armed &&
        !swapped &&
        e.kind === "before-move" &&
        e.path === archivedChild
      ) {
        swapped = true;
        fs.renameSync(parent, `${parent}.saved`);
        fs.writeFileSync(parent, replacement);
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
          (k === "tui.select.confirm" && d === "\r"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      switchSession: async () => {
        switched = true;
        return { cancelled: false };
      },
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
                    !armed &&
                    !frame.includes("Loading") &&
                    picker.props.state.records.length
                  ) {
                    armed = true;
                    picker.handleInput("\r");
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
    try {
      await runSessions({} as ExtensionAPI, ctx, "archived");
    } finally {
      stop();
    }
    assert.ok(swapped);
    assert.equal(switched, false);
    assert.ok(notices.some((m) => /identity changed/i.test(m)));
    assert.equal(fs.readFileSync(parent, "utf8"), replacement);
    assert.ok(fs.existsSync(`${parent}.saved`));
    assert.deepEqual(fs.readFileSync(siblingSide), siblingSideBefore);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted Enter restores and resumes a legacy archive whose tag rewrite replaces the inode", async () => {
  const fs = (await import("node:fs")).default,
    { rebuildSidecarSync } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-resume-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      archived = join(dir, "sessions-archive", slug, "x.jsonl"),
      live = join(dir, "sessions", slug, "x.jsonl");
    mkdirSync(join(dir, "sessions-archive", slug), { recursive: true });
    writeFileSync(
      archived,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "session_info", id: "name", name: "[ARCHIVE] Old" })}\n`,
    );
    assert.equal(rebuildSidecarSync(archived).status, "written");
    let attempted = false,
      target = "";
    const notices: string[] = [];
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.select.confirm" && d === "\r"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      switchSession: async (path: string) => {
        target = path;
        return { cancelled: false };
      },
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
                    !attempted &&
                    !frame.includes("Loading") &&
                    picker.props.state.records.length
                  ) {
                    attempted = true;
                    picker.handleInput("\r");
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
    await runSessions({} as ExtensionAPI, ctx, "archived");
    assert.ok(attempted);
    assert.equal(target, live);
    assert.equal(fs.existsSync(archived), false);
    assert.match(fs.readFileSync(live, "utf8"), /"name":"Old"/);
    assert.ok(!notices.some((m) => /identity changed/i.test(m)));
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted live rename retains an unrelated same-path archive slug snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "picker-rename-isolation-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let stage = 0;
  const events: string[] = [];
  const original = SessionCatalog.prototype.load;
  let loads = 0;
  SessionCatalog.prototype.load = function (scope, cwd, opts = {}) {
    loads++;
    return original.call(this, scope, cwd, opts);
  };
  const stop = setReadProbe((e) => {
    if (
      stage >= 2 &&
      e.path.includes("sessions-archive") &&
      (e.kind === "readdir" || e.kind === "scan")
    )
      events.push(`${e.kind}:${e.path}`);
  });
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archived = join(dir, "sessions-archive", slug, "x.jsonl");
    for (const [path, id] of [
      [live, "live"],
      [archived, "different"],
    ]) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(
        path,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: id } })}\n`,
      );
    }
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
                  picker.render(120);
                  const state = picker.props.state,
                    records = state.records;
                  if (stage === 0 && !state.loading && records.length) {
                    stage = 1;
                    state.cycleScope();
                    picker.props.onReload(state.scope);
                  } else if (
                    stage === 1 &&
                    !state.loading &&
                    loads >= 2 &&
                    records.some((r: any) => r.info.path === archived)
                  ) {
                    stage = 2;
                    const row = records.find((r: any) => r.info.path === live);
                    assert.ok(row);
                    picker.props.onRename(row, "Renamed");
                  } else if (stage === 2 && !state.loading && loads >= 3) {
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "all");
    assert.equal(stage, 3);
    assert.deepEqual(events, []);
  } finally {
    stop();
    SessionCatalog.prototype.load = original;
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an instantly completing loader cannot start before delayed first host render", async () => {
  const previous = SessionCatalog.prototype.load,
    order: string[] = [];
  SessionCatalog.prototype.load = async function () {
    order.push("load-start");
    order.push("load-end");
    return [];
  };
  try {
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
            let picker: any;
            const tui = {
              requestRender() {
                setTimeout(() => picker.render(80), 0);
              },
            };
            picker = factory(tui, theme, bindings, done);
            order.push("mounted");
            setTimeout(() => {
              assert.deepEqual(order, ["mounted"]);
              order.push("first-render");
              picker.render(80);
              setTimeout(() => picker.handleInput("\u001b"), 100);
            }, 60);
          }),
      },
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "");
    assert.deepEqual(order, [
      "mounted",
      "first-render",
      "load-start",
      "load-end",
    ]);
  } finally {
    SessionCatalog.prototype.load = previous;
  }
});

test("cancelled picker requests ignore late progress and warnings after Esc or scope switch", async () => {
  const original = SessionCatalog.prototype.load;
  for (const action of ["escape", "scope"] as const) {
    let release!: () => void,
      started!: () => void,
      stage = 0,
      calls = 0;
    const gate = new Promise<void>((r) => (release = r)),
      entered = new Promise<void>((r) => (started = r));
    const notices: string[] = [];
    const stale: any = {
      info: {
        path: "/stale.jsonl",
        id: "old",
        cwd: "/project",
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
        firstMessage: "old",
        allMessagesText: "old",
      },
      archived: false,
    };
    SessionCatalog.prototype.load = async function (
      _scope,
      _cwd,
      options = {},
    ) {
      if (++calls === 1) {
        started();
        await gate;
        options.onWarning?.("stale warning");
        await options.onProgress?.([stale], {
          loaded: 1,
          total: 1,
          phase: "live",
        });
        return [stale];
      }
      return [];
    };
    try {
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
              let picker: any;
              const tui = {
                requestRender() {
                  setTimeout(() => picker.render(100), 0);
                },
              };
              picker = factory(tui, theme, bindings, done);
              picker.render(100);
              void (async () => {
                await entered;
                if (action === "escape") {
                  picker.handleInput("\u001b");
                  release();
                } else {
                  picker.props.state.cycleScope();
                  picker.props.onReload(picker.props.state.scope);
                  release();
                  await new Promise((r) => setTimeout(r, 80));
                  assert.ok(
                    !picker.props.state.records.some(
                      (r: any) => r.info.path === "/stale.jsonl",
                    ),
                  );
                  stage = 1;
                  picker.handleInput("\u001b");
                }
              })();
            }),
        },
      } as unknown as ExtensionCommandContext;
      await runSessions({} as ExtensionAPI, ctx, "");
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(notices, []);
      if (action === "scope") assert.equal(stage, 1);
    } finally {
      release();
      SessionCatalog.prototype.load = original;
    }
  }
});

test("invalid alias after rename or delete prompt is refused without throwing or changing either session", async () => {
  const { symlinkSync, unlinkSync, readFileSync } = await import("node:fs");
  for (const action of ["rename", "delete"] as const)
    for (const invalid of ["self-link", "file", "retarget"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "picker-invalid-prompt-")),
        old = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = dir;
      let stage = 0;
      const notices: string[] = [];
      try {
        const root = join(dir, "sessions"),
          a = join(root, "A", "x.jsonl"),
          b = join(root, "B", "x.jsonl"),
          alias = join(root, cwdDirName("/project"));
        for (const [path, id] of [
          [a, "a"],
          [b, "b"],
        ]) {
          mkdirSync(join(path, ".."), { recursive: true });
          writeFileSync(
            path,
            `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
          );
        }
        symlinkSync(join(root, "A"), alias);
        const before = [readFileSync(a), readFileSync(b)];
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
              (k === "app.session.delete" && d === "\u0004"),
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
                        picker.handleInput(
                          action === "rename" ? "\u0012" : "\u0004",
                        );
                      } else if (
                        stage === 1 &&
                        ((action === "rename" && frame.includes("Rename")) ||
                          (action === "delete" && frame.includes("Delete")))
                      ) {
                        stage = 2;
                        unlinkSync(alias);
                        if (invalid === "self-link") symlinkSync(alias, alias);
                        else if (invalid === "file")
                          writeFileSync(alias, "not directory");
                        else symlinkSync(join(root, "B"), alias);
                        if (action === "rename") picker.handleInput("Changed");
                        picker.handleInput("\r");
                        setTimeout(() => picker.handleInput("\u001b"), 60);
                      }
                    }, 16);
                  },
                };
                picker = factory(tui, theme, bindings, done);
                picker.render(120);
                setTimeout(() => picker.handleInput("\u001b"), 3000).unref();
              }),
          },
        } as unknown as ExtensionCommandContext;
        await runSessions({} as ExtensionAPI, ctx, "");
        assert.equal(stage, 2, `${action} ${invalid}`);
        assert.ok(
          notices.some((m) => /invalid session (source|destination)/i.test(m)),
          JSON.stringify(notices),
        );
        assert.deepEqual(readFileSync(a), before[0]);
        assert.deepEqual(readFileSync(b), before[1]);
      } finally {
        clearLiteCache();
        if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = old;
        rmSync(dir, { recursive: true, force: true });
      }
    }
});

test("archived parent confirmation counts hidden child and its live twin", async () => {
  const { archiveSessionFile } = await import("../../src/archive.ts"),
    { existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "picker-archived-hidden-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let stage = 0;
  const notices: string[] = [];
  try {
    const base = join(dir, "sessions", cwdDirName("/project")),
      parent = join(base, "a.jsonl"),
      child = join(base, "b.jsonl");
    mkdirSync(base, { recursive: true });
    const write = (path: string, id: string, up?: string) =>
      writeFileSync(
        path,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(up ? { parentSession: up } : {}) })}\n`,
      );
    write(parent, "p");
    write(child, "c", parent);
    const archived = archiveSessionFile(parent);
    assert.equal(archived.length, 2);
    write(child, "c", parent);
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "tui.select.confirm" && d === "\r") ||
          (k === "app.session.delete" && d === "\u0004"),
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
                    picker.handleInput("\u0004");
                  } else if (
                    stage === 1 &&
                    frame.includes("Delete 3 sessions?")
                  ) {
                    stage = 2;
                    picker.handleInput("\r");
                  } else if (
                    stage === 2 &&
                    notices.some((m) => m.startsWith("Deleted"))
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
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "archived");
    assert.equal(stage, 3);
    assert.ok(notices.includes("Deleted 3 sessions"));
    assert.equal(existsSync(child), false);
    assert.ok(archived.every((p) => !existsSync(p)));
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uncertain SDK rename refreshes affected aliases without re-enumerating unrelated slugs", async () => {
  const fs = (await import("node:fs")).default,
    { FullTextStore } = await import("../../src/fork/full-text.ts"),
    dir = mkdtempSync(join(tmpdir(), "uncertain-scope-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let stage = 0,
    loads = 0,
    epochBefore = -1,
    epochAfter = -1;
  const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [],
    stop = setReadProbe((e) => {
      if (stage >= 3) events.push(e);
    }),
    originalLoad = SessionCatalog.prototype.load,
    originalApply = FullTextStore.prototype.applyMutation;
  SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
    loads++;
    return originalLoad.call(this, scope, cwd, options);
  };
  FullTextStore.prototype.applyMutation = function (result) {
    epochBefore = this.epoch;
    originalApply.call(this, result);
    epochAfter = this.epoch;
  };
  try {
    const slug = cwdDirName("/project"),
      file = join(dir, "sessions", slug, "x.jsonl"),
      other = join(dir, "sessions", "other", "y.jsonl"),
      archived = join(dir, "sessions-archive", "archive-other", "z.jsonl");
    for (const [path, id] of [
      [file, "a"],
      [other, "b"],
      [archived, "c"],
    ]) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(
        path,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "title" } })}\n${JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: "token" } })}\n`,
      );
    }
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
    const pi = {
        setSessionName() {
          throw Error("uncertain SDK failure");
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
                    const frame = picker.render(120).join("\n"),
                      state = picker.props.state,
                      rows = state.records;
                    if (
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      rows.length
                    ) {
                      stage = 1;
                      state.cycleScope();
                      picker.props.onReload(state.scope);
                    } else if (
                      stage === 1 &&
                      !frame.includes("Loading") &&
                      rows.length === 3
                    ) {
                      stage = 2;
                      picker.handleInput("token");
                      picker.handleInput("\u000f");
                    } else if (
                      stage === 2 &&
                      rows.filter((r: any) =>
                        r.info.allMessagesText.includes("token"),
                      ).length === 3
                    ) {
                      stage = 3;
                      picker.props.onRename(
                        rows.find((r: any) => r.info.path === file),
                        "new",
                      );
                      setTimeout(() => tui.requestRender(), 30);
                    } else if (
                      stage === 3 &&
                      !frame.includes("Loading") &&
                      loads >= 3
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
    await runSessions(pi as never, ctx as never, "all");
    assert.equal(stage, 4);
    assert.ok(epochAfter > epochBefore);
    assert.equal(
      events.filter(
        (e) =>
          e.kind === "readdir" &&
          (e.path === join(dir, "sessions") ||
            e.path === join(dir, "sessions-archive") ||
            e.path === join(dir, "sessions", "other") ||
            e.path === join(dir, "sessions-archive", "archive-other")),
      ).length,
      0,
    );
    assert.equal(
      events.filter(
        (e) =>
          (e.kind === "scan" || e.kind === "readStart") &&
          (e.path === other || e.path === archived),
      ).length,
      0,
    );
    assert.equal(fs.existsSync(other), true);
  } finally {
    stop();
    SessionCatalog.prototype.load = originalLoad;
    FullTextStore.prototype.applyMutation = originalApply;
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Enter then deferred archive and shutdown work through a symlinked sessions root", async () => {
  const { symlinkSync, existsSync, realpathSync } = await import("node:fs"),
    { deferArchive } = await import("../../src/commands.ts"),
    { readPending } = await import("../../src/state.ts"),
    { default: plugin } = await import("../../src/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "resume-deferred-root-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let current: string | undefined;
  const notices: string[] = [];
  try {
    const physical = join(dir, "physical-sessions"),
      logical = join(dir, "sessions");
    mkdirSync(physical);
    symlinkSync(physical, logical);
    const file = join(logical, cwdDirName("/project"), "x.jsonl");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.confirm" && d === "\r") ||
          (k === "tui.select.cancel" && d === "\u001b"),
      };
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: {
        getSessionFile: () => current,
        getSessionId: () => "id",
      },
      switchSession: async (path: string) => {
        current = path;
        return { cancelled: false };
      },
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
                    !frame.includes("Loading") &&
                    picker.props.state.records.length
                  )
                    picker.handleInput("\r");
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
    assert.equal(current, realpathSync(file));
    assert.equal(deferArchive({} as never, ctx as never), true);
    assert.equal(readPending().id?.path, file);
    const handlers = new Map<string, Function>();
    plugin({
      registerCommand() {},
      registerTool() {},
      on: (n: string, f: Function) => handlers.set(n, f),
      getSessionName: () => undefined,
    } as never);
    handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.equal(existsSync(file), false);
    assert.equal(
      existsSync(
        join(dir, "sessions-archive", cwdDirName("/project"), "x.jsonl"),
      ),
      true,
    );
    assert.equal(readPending().id, undefined);
    const external = join(dir, "outside.jsonl");
    writeFileSync(external, "outside");
    current = external;
    assert.equal(deferArchive({} as never, ctx as never), false);
    assert.ok(notices.some((m) => /outside/i.test(m)));
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted hard-link current session defers archive and refuses delete", async () => {
  const fs = (await import("node:fs")).default,
    { readPending } = await import("../../src/state.ts");
  for (const action of ["archive", "delete"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "picker-hardlink-current-actions-")),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    let stage = 0;
    const notices: string[] = [];
    try {
      const selected = join(
          dir,
          "sessions",
          cwdDirName("/project"),
          "selected.jsonl",
        ),
        running = join(dir, "sessions", "other", "running.jsonl");
      mkdirSync(join(selected, ".."), { recursive: true });
      mkdirSync(join(running, ".."), { recursive: true });
      writeFileSync(
        running,
        `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
      fs.linkSync(running, selected);
      const before = fs.readFileSync(running),
        theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.cancel" && d === "\u001b") ||
            (k === "tui.select.confirm" && d === "\r") ||
            (k === "app.session.delete" && d === "\u0004"),
        };
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: {
          getSessionFile: () => running,
          getSessionId: () => "id",
        },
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
                      picker.handleInput(
                        action === "archive" ? "\u0001" : "\u0004",
                      );
                    } else if (
                      stage === 1 &&
                      action === "archive" &&
                      frame.includes(
                        "Archive the current session when it closes?",
                      )
                    ) {
                      stage = 2;
                      picker.handleInput("\r");
                    } else if (
                      (stage === 2 &&
                        action === "archive" &&
                        notices.some((m) => /will be archived/i.test(m))) ||
                      (stage === 1 &&
                        action === "delete" &&
                        notices.some((m) => /currently active/i.test(m)))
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
      await runSessions({} as never, ctx as never, "active");
      assert.equal(stage, 3);
      assert.equal(fs.existsSync(selected), true);
      assert.equal(fs.existsSync(running), true);
      assert.deepEqual(fs.readFileSync(running), before);
      if (action === "archive") assert.equal(readPending().id?.path, running);
      else assert.equal(readPending().id, undefined);
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("mounted disk confirmation tolerates two FIFO neighbors and FIFO metadata without opening them", async () => {
  const { spawnSync, execFileSync } = await import("node:child_process"),
    { pathToFileURL } = await import("node:url"),
    { resolve } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "picker-three-fifo-")),
    slug = cwdDirName("/project"),
    base = join(dir, "sessions", slug),
    file = join(base, "a.jsonl"),
    f1 = join(base, "b.jsonl"),
    f2 = join(base, "c.jsonl"),
    meta = join(base, "subagent-artifacts", "r_meta.json");
  try {
    mkdirSync(join(base, "subagent-artifacts"), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "id", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    assert.equal(spawnSync("mkfifo", [f1, f2, meta]).status, 0);
    const commands = pathToFileURL(resolve("src/commands.ts")).href;
    const script = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const forbidden=new Set(${JSON.stringify([f1, f2, meta])});let calls=[];const open=fs.openSync;fs.openSync=function(p,...a){if(forbidden.has(String(p)))calls.push(String(p));return open.call(this,p,...a)};syncBuiltinESMExports();const {runSessions}=await import(${JSON.stringify(commands)});let stage=0,notices=[];const theme={fg:(_,s)=>s,bg:(_,s)=>s,bold:s=>s},bindings={matches:(d,k)=>(k==='tui.select.cancel'&&d==='\\u001b')||(k==='tui.select.confirm'&&d==='\\r')||(k==='app.session.delete'&&d==='\\u0004')};const ctx={mode:'tui',cwd:'/project',sessionManager:{getSessionFile:()=>undefined},ui:{notify:m=>notices.push(m),custom:factory=>new Promise(done=>{let picker,queued=false;const tui={requestRender(){if(queued)return;queued=true;setTimeout(()=>{queued=false;const frame=picker.render(120).join('\\n');if(stage===0&&!frame.includes('Loading')&&picker.props.state.records.length){stage=1;picker.handleInput('\\u0004')}else if(stage===1&&frame.includes('Delete 1 session?')){stage=2;picker.handleInput('\\r')}else if(stage===2&&notices.some(m=>m.startsWith('Deleted'))){stage=3;picker.handleInput('\\u001b')}},16)}};picker=factory(tui,theme,bindings,done);picker.render(120);setTimeout(()=>picker.handleInput('\\u001b'),5000).unref()})}};await runSessions({},ctx,'active');console.log(JSON.stringify({stage,notices,calls}));`;
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, PI_CODING_AGENT_DIR: dir },
      },
    );
    const result = JSON.parse(output.trim());
    assert.equal(result.stage, 3);
    assert.ok(result.notices.includes("Deleted 1 session"));
    assert.deepEqual(result.calls, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Enter, physical SDK fork parent, archive and cold reopen preserve relation and subtree operations", async () => {
  const fs = (await import("node:fs")).default,
    { archiveSessionFile, restoreSessionFile } = await import(
      "../../src/archive.ts"
    ),
    { deleteSessionFile } = await import("../../src/delete.ts"),
    { planSubtree } = await import("../../src/fork/subtree-plan.ts"),
    { buildRows } = await import("../../src/sessions.ts"),
    { parseQuery } = await import("../../src/search.ts");
  for (const operation of ["restore", "delete"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "canonical-fork-parent-")),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    let selected: string | undefined;
    try {
      const physical = join(dir, "physical-sessions"),
        root = join(dir, "sessions"),
        slug = cwdDirName("/project");
      mkdirSync(physical);
      fs.symlinkSync(physical, root);
      const parent = join(root, slug, "p.jsonl"),
        child = join(root, slug, "c.jsonl");
      mkdirSync(join(parent, ".."), { recursive: true });
      const header = (id: string, parentSession?: string) =>
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
          ...(parentSession ? { parentSession } : {}),
        }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "shared",
          message: { role: "user", content: id },
        }) +
        "\n";
      writeFileSync(parent, header("parent"));
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            (k === "tui.select.confirm" && d === "\r") ||
            (k === "tui.select.cancel" && d === "\u001b"),
        };
      const ctx = {
        mode: "tui",
        cwd: "/project",
        sessionManager: { getSessionFile: () => undefined },
        switchSession: async (path: string) => {
          selected = path;
          return { cancelled: false };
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
                      !frame.includes("Loading") &&
                      picker.props.state.records.length
                    )
                      picker.handleInput("\r");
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
      assert.equal(selected, fs.realpathSync(parent));
      writeFileSync(child, header("child", selected));
      const moved = archiveSessionFile(parent);
      assert.equal(moved.length, 2);
      clearLiteCache();
      const rows = await new SessionCatalog().load("all", "/project", {
          sources: ["archive"],
        }),
        p = rows.find((r) => r.rawId === "parent")!,
        c = rows.find((r) => r.rawId === "child")!;
      assert.ok(p && c);
      assert.equal(c.relation, "fork");
      assert.equal(
        buildRows(rows, {
          query: parseQuery(""),
          sort: "threaded",
          expand: new Set([p.info.path]),
        }).find((r) => r.record.rawId === "child")?.depth,
        1,
      );
      const plan = planSubtree(p.info.path, operation);
      assert.equal(plan.kind, "ok");
      if (plan.kind !== "ok") continue;
      assert.deepEqual(new Set(plan.paths), new Set(moved));
      if (operation === "restore")
        assert.equal(restoreSessionFile(p.info.path).length, 2);
      else
        assert.equal(
          deleteSessionFile(p.info.path, {
            ops: {
              trash: () => false,
              remove: (path) => rmSync(path, { recursive: true, force: true }),
            },
          }).deleted.length,
          2,
        );
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("warm archive slug publishes a cancellable intermediate host frame without enumeration or scans", async () => {
  const { rebuildSidecarSync } = await import(
    "../../src/fork/archive-sidecar.ts"
  );
  const dir = mkdtempSync(join(tmpdir(), "warm-batches-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
  const stop = setReadProbe((e) => events.push(e));
  let stage = 0,
    signal: AbortSignal | undefined;
  const original = SessionCatalog.prototype.load;
  SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
    signal = options.signal;
    return original.call(this, scope, cwd, options);
  };
  try {
    const base = join(dir, "sessions-archive", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    for (let i = 0; i < 40; i++) {
      const file = join(base, `${String(i).padStart(2, "0")}.jsonl`);
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id: `id-${i}`, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: `visible-${i}` } })}\n`,
      );
      assert.equal(rebuildSidecarSync(file).status, "written");
    }
    clearLiteCache();
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, a: string) =>
          a === "tui.select.cancel" && d === "\u001b",
      },
      ctx = {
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
                      stage === 4 &&
                      frame.includes("32/40") &&
                      frame.includes("visible-")
                    ) {
                      stage = 5;
                      picker.handleInput("\u001b");
                      return;
                    }
                    if (frame.includes("Loading")) return;
                    if (stage === 0) {
                      stage = 1;
                      picker.handleInput("\u0014");
                    } else if (stage === 1 && frame.includes("visible-")) {
                      stage = 2;
                      picker.handleInput("\u0014");
                    } else if (stage === 2 && frame.includes("visible-")) {
                      stage = 3;
                      picker.handleInput("\u0014");
                    } else if (stage === 3 && !frame.includes("visible-")) {
                      stage = 4;
                      events.length = 0;
                      picker.handleInput("\u0014");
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
    await runSessions(
      {} as ExtensionAPI,
      ctx as unknown as ExtensionCommandContext,
      "",
    );
    assert.equal(stage, 5);
    assert.equal(signal?.aborted, true);
    assert.deepEqual(
      events.filter((e) => e.kind === "readdir" || e.kind === "scan"),
      [],
    );
  } finally {
    SessionCatalog.prototype.load = original;
    stop();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted rename refuses a published live alias redirected into archive without changing archived sidecar", async () => {
  const { symlinkSync, unlinkSync, readFileSync } = await import("node:fs"),
    { rebuildSidecarSync, sidecarPath } = await import(
      "../../src/fork/archive-sidecar.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "rename-cross-tree-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let stage = 0;
  const notices: string[] = [];
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "B", "x.jsonl"),
      alias = join(dir, "sessions", cwdDirName("/project"));
    for (const [file, id] of [
      [live, "live"],
      [archived, "archived"],
    ]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
    }
    assert.equal(rebuildSidecarSync(archived).status, "written");
    symlinkSync(join(dir, "sessions", "A"), alias);
    const liveBefore = readFileSync(live),
      archiveBefore = readFileSync(archived),
      sideBefore = readFileSync(sidecarPath(archived));
    const theme = {
        fg: (_: string, s: string) => s,
        bg: (_: string, s: string) => s,
        bold: (s: string) => s,
      },
      bindings = {
        matches: (d: string, k: string) =>
          (k === "tui.select.cancel" && d === "\u001b") ||
          (k === "app.session.rename" && d === "\u0012"),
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
                    const frame = picker.render(120).join("\n");
                    if (
                      stage === 0 &&
                      !frame.includes("Loading") &&
                      picker.props.state.records.length
                    ) {
                      stage = 1;
                      unlinkSync(alias);
                      symlinkSync(join(dir, "sessions-archive", "B"), alias);
                      picker.handleInput("\u0012");
                      setTimeout(() => picker.handleInput("\u001b"), 100);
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
    await runSessions(
      {} as ExtensionAPI,
      ctx as unknown as ExtensionCommandContext,
      "",
    );
    assert.equal(stage, 1);
    assert.ok(
      notices.some((n) => /invalid session (source|destination)/i.test(n)),
      JSON.stringify(notices),
    );
    assert.deepEqual(readFileSync(live), liveBefore);
    assert.deepEqual(readFileSync(archived), archiveBefore);
    assert.deepEqual(readFileSync(sidecarPath(archived)), sideBefore);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted confirmation binds the published identity across a same-tree ancestor retarget", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "plan-same-tree-retarget-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let stage = 0,
    swapped = false,
    reads = 0;
  const notices: string[] = [];
  try {
    const a = join(dir, "sessions", "A"),
      b = join(dir, "sessions", "B"),
      alias = join(dir, "sessions", cwdDirName("/project"));
    for (const [base, id] of [
      [a, "a"],
      [b, "b"],
    ]) {
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "x.jsonl"),
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
    }
    fs.symlinkSync(a, alias);
    const target = fs.statSync(join(b, "x.jsonl")),
      originalRead = fs.readSync,
      originalReadFile = fs.readFileSync;
    fs.readSync = ((fd: number, ...args: any[]) => {
      const st = fs.fstatSync(fd);
      if (st.dev === target.dev && st.ino === target.ino) reads++;
      return (originalRead as any)(fd, ...args);
    }) as typeof fs.readSync;
    fs.readFileSync = ((p: any, ...args: any[]) => {
      try {
        const st = typeof p === "number" ? fs.fstatSync(p) : fs.statSync(p);
        if (st.dev === target.dev && st.ino === target.ino) reads++;
      } catch {}
      return (originalReadFile as any)(p, ...args);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    const stop = setGuardProbe((e) => {
      if (
        stage === 1 &&
        !swapped &&
        e.kind === "directory-before-open" &&
        e.path === alias
      ) {
        swapped = true;
        fs.unlinkSync(alias);
        fs.symlinkSync(b, alias);
      }
    });
    try {
      const theme = {
          fg: (_: string, s: string) => s,
          bg: (_: string, s: string) => s,
          bold: (s: string) => s,
        },
        bindings = {
          matches: (d: string, k: string) =>
            k === "tui.select.cancel" && d === "\u001b",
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
                      const frame = picker.render(120).join("\n");
                      if (
                        stage === 0 &&
                        !frame.includes("Loading") &&
                        picker.props.state.records.length
                      ) {
                        stage = 1;
                        picker.handleInput("\u0001");
                      } else if (
                        stage === 1 &&
                        notices.some((n) =>
                          /invalid session destination/i.test(n),
                        )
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
      await runSessions(
        {} as ExtensionAPI,
        ctx as unknown as ExtensionCommandContext,
        "",
      );
      assert.equal(stage, 2);
      assert.equal(swapped, true);
      assert.equal(reads, 0);
    } finally {
      stop();
      fs.readSync = originalRead;
      fs.readFileSync = originalReadFile;
      syncBuiltinESMExports();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounted rename reports a late SDK-boundary identity refusal exactly once", async () => {
  const fs = (await import("node:fs")).default,
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "rename-boundary-notice-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let stage = 0,
    swapped = false;
  const notices: string[] = [];
  try {
    const a = join(dir, "sessions", "A", "x.jsonl"),
      b = join(dir, "sessions", "B", "x.jsonl"),
      alias = join(dir, "sessions", cwdDirName("/project")),
      selected = join(alias, "x.jsonl");
    for (const [path, id] of [
      [a, "a"],
      [b, "b"],
    ]) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(
        path,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
    }
    fs.symlinkSync(join(dir, "sessions", "A"), alias);
    const beforeA = fs.readFileSync(a),
      beforeB = fs.readFileSync(b);
    const stop = setGuardProbe((e) => {
      if (
        !swapped &&
        e.kind === "rename-before-sdk-open" &&
        e.path === selected
      ) {
        swapped = true;
        fs.unlinkSync(alias);
        fs.symlinkSync(join(dir, "sessions", "B"), alias);
      }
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
            (k === "tui.select.confirm" && d === "\r") ||
            (k === "app.session.rename" && d === "\u0012"),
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
                      const frame = picker.render(120).join("\n");
                      if (
                        stage === 0 &&
                        !frame.includes("Loading") &&
                        picker.props.state.records.length
                      ) {
                        stage = 1;
                        picker.handleInput("\u0012");
                      } else if (
                        stage === 1 &&
                        frame.includes("Rename Session")
                      ) {
                        stage = 2;
                        picker.handleInput("New name");
                        picker.handleInput("\r");
                        setTimeout(() => picker.handleInput("\u001b"), 100);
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
      await runSessions(
        {} as ExtensionAPI,
        ctx as unknown as ExtensionCommandContext,
        "",
      );
      assert.equal(stage, 2);
      assert.equal(swapped, true);
      assert.equal(
        notices.filter((n) => /invalid session destination/i.test(n)).length,
        1,
        JSON.stringify(notices),
      );
      assert.deepEqual(fs.readFileSync(a), beforeA);
      assert.deepEqual(fs.readFileSync(b), beforeB);
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});


function mountedControlledTree(
  dir: string,
  cwds: readonly string[],
): void {
  for (const cwd of cwds) {
    const base = join(dir, "sessions", cwdDirName(cwd));
    mkdirSync(base, { recursive: true });
    for (let index = 0; index < 4; index++) {
      const id = `${cwd.replaceAll("/", "")}-${index}`;
      writeFileSync(
        join(base, `${index}.jsonl`),
        `${JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd,
          timestamp: "2025-01-01T00:00:00.000Z",
        })}\n${JSON.stringify({
          type: "message",
          id: "m",
          message: { role: "user", content: `title ${id}` },
        })}\n`,
      );
    }
  }
}

function makeControlledHost() {
  const theme = {
    fg: (_: string, text: string) => text,
    bg: (_: string, text: string) => text,
    bold: (text: string) => text,
  };
  const bindings = {
    matches: (data: string, action: string) =>
      (action === "tui.input.tab" && data === "\t") ||
      (action === "tui.select.cancel" && data === "\u001b"),
  };
  let picker: any;
  let state: any;
  let finished = false;
  let renders = 0;
  let frame = "";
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
              if (queued || finished) return;
              queued = true;
              queueMicrotask(() => {
                queued = false;
                if (finished) return;
                renders++;
                frame = picker.render(120).join("\n");
              });
            },
          };
          picker = factory(tui, theme, bindings, (value: unknown) => {
            finished = true;
            done(value);
          });
          state = picker.props.state;
          renders++;
          frame = picker.render(120).join("\n");
        }),
    },
  } as unknown as ExtensionCommandContext;
  const run = runSessions({} as ExtensionAPI, ctx, "");
  const waitFor = async (predicate: () => boolean, label: string) => {
    for (let index = 0; index < 4000; index++) {
      if (predicate()) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(`Timed out waiting for ${label}: ${frame.slice(0, 160)}`);
  };
  return {
    picker: () => picker as { handleInput(data: string): void },
    state: () => state as {
      loading: boolean;
      rows(): { record: { info: { path: string } } }[];
    },
    frame: () => frame,
    renders: () => renders,
    run,
    waitFor,
  };
}

test("controlled-clock picker publishes the real first local batch, waits for slow I/O, and keeps final rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "controlled-progress-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const originalLoad = SessionCatalog.prototype.load;
  const cwds = ["/project", "/a", "/b", "/c", "/d"];
  let reads = 0;
  let progressCount = 0;
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  const gate = new Promise<void>((r) => (release = r));
  SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
    if (scope !== "all") return originalLoad.call(this, scope, cwd, options);
    const originalProgress = options.onProgress;
    return originalLoad.call(this, scope, cwd, {
      ...options,
      readBlock: async (read) => {
        reads++;
        if (reads === 17) {
          entered();
          await gate;
        }
        return read();
      },
      onProgress(records, progress) {
        progressCount++;
        return originalProgress?.(records, progress);
      },
    });
  };
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2025, 0, 1) });
  try {
    mountedControlledTree(dir, cwds);
    const host = makeControlledHost();
    await host.waitFor(
      () => !host.state().loading && host.state().rows().length === 4,
      "initial current scope",
    );
    assert.equal(progressCount, 0);
    host.picker().handleInput("\t");
    await reached;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(progressCount, 1);
    assert.equal(host.state().rows().length, 4);
    assert.equal(host.state().loading, true);

    mock.timers.tick(50);
    await host.waitFor(
      () => host.state().rows().length === 8,
      "slow batch timer publish",
    );
    assert.equal(progressCount, 2);
    assert.equal(host.state().loading, true);

    release();
    await host.waitFor(
      () => !host.state().loading && host.state().rows().length === 20,
      "final all-scope rows",
    );
    assert.equal(progressCount, 2);
    assert.match(host.frame(), /Sessions \(All\)/);
    assert.doesNotMatch(host.frame(), /Loading/);
    host.picker().handleInput("\u001b");
    await host.run;
  } finally {
    SessionCatalog.prototype.load = originalLoad;
    mock.timers.reset();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("closing the controlled-clock picker aborts a pending local publication timer without stale frames", async () => {
  const dir = mkdtempSync(join(tmpdir(), "controlled-progress-close-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const originalLoad = SessionCatalog.prototype.load;
  const cwds = ["/project", "/a", "/b", "/c"];
  let reads = 0;
  let progressCount = 0;
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  const gate = new Promise<void>((r) => (release = r));
  SessionCatalog.prototype.load = function (scope, cwd, options = {}) {
    if (scope !== "all") return originalLoad.call(this, scope, cwd, options);
    const originalProgress = options.onProgress;
    return originalLoad.call(this, scope, cwd, {
      ...options,
      readBlock: async (read) => {
        reads++;
        if (reads === 17) {
          entered();
          await gate;
        }
        return read();
      },
      onProgress(records, progress) {
        progressCount++;
        return originalProgress?.(records, progress);
      },
    });
  };
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2025, 0, 1) });
  try {
    mountedControlledTree(dir, cwds);
    const host = makeControlledHost();
    await host.waitFor(
      () => !host.state().loading && host.state().rows().length === 4,
      "initial current scope",
    );
    host.picker().handleInput("\t");
    await reached;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeCloseProgress = progressCount;
    const beforeCloseRenders = host.renders();
    host.picker().handleInput("\u001b");
    await host.run;
    mock.timers.tick(500);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(progressCount, beforeCloseProgress);
    assert.equal(host.renders(), beforeCloseRenders);
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(progressCount, beforeCloseProgress);
  } finally {
    SessionCatalog.prototype.load = originalLoad;
    mock.timers.reset();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
