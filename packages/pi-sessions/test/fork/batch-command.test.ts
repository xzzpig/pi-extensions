import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { fixture } from "./batch-fixture.ts";
import {
  BatchProgressPanel,
  PROGRESS_FRAMES,
} from "../../src/fork/batch-archive/progress.ts";
import type {
  BatchProgressEvent,
  BatchProgressListener,
} from "../../src/fork/batch-archive/protocol.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import plugin from "../../src/index.ts";
import { readPending } from "../../src/state.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
test("shared preview and picker lifecycle", async (t) => {
  const { req, add } = fixture(t);
  const commands = new Map<string, Function>();
  plugin({
    registerCommand: (name: string, c: { handler: Function }) =>
      commands.set(name, c.handler),
    on() {},
    registerTool() {},
  } as unknown as ExtensionAPI);
  const archive = commands.get("archive")!;
  const current = add("current");
  const messages: string[] = [];
  const notices: string[] = [];
  let restricted = false,
    cancel = false,
    accepted = false,
    closed = false;
  const ctx = {
    cwd: req.cwd,
    hasUI: true,
    mode: "tui",
    sessionManager: {
      getSessionFile: () => current,
      getSessionId: () => "current",
    },
    ui: {
      notify: (msg: string) => notices.push(msg),
      confirm: async (_: string, msg: string) => {
        messages.push(msg);
        return accepted;
      },
      input: async () => {
        assert.ok(closed);
        return cancel ? undefined : "2025-01-01";
      },
      custom: (factory: Function) =>
        new Promise((resolve, reject) => {
          const theme = {
            fg: (_: string, s: string) => s,
            bg: (_: string, s: string) => s,
            bold: (s: string) => s,
          };
          let isPanel = false;
          const picker = factory(
            { requestRender() {} },
            theme,
            {
              matches: (s: string, k: string) =>
                s === "\x1b"
                  ? k === "tui.select.cancel"
                  : s === "\x0e" && k === "app.session.toggleNamedFilter",
            },
            (value: unknown) => {
              if (!isPanel) closed = true;
              resolve(value);
            },
          );
          if (picker instanceof BatchProgressPanel) {
            isPanel = true;
            picker.render(120);
            return;
          }
          const key = (s: string) => {
            picker.handleInput(s);
          };
          picker.render(120);
          key("\x02");
          let tries = 0;
          const timer = setInterval(() => {
            try {
              const frame = picker.render(120).join("");
              if (++tries > 200) throw Error(frame);
              if (frame.includes("Loading")) return;
              clearInterval(timer);
              if (restricted) {
                key("\x02");
                assert.ok(!closed);
                key("\x1b");
                return;
              }
              key("\x0e");
              key("\x02");
              key("\x0e");
              key("x");
              key("\x02");
              key("\x7f");
              key("\x02");
              assert.ok(closed);
            } catch (e) {
              clearInterval(timer);
              reject(e);
            }
          }, 10);
        }),
    },
  };
  await archive("before 30d", ctx);
  assert.deepEqual(readPending(), {});
  await archive("30d", ctx);
  assert.equal(messages.length, 0);
  const old = add("old");
  await archive("30d", { ...ctx, hasUI: false });
  await archive("2025-01-01", ctx);
  assert.equal(messages.length, 1);
  await commands.get("sessions")!("active", ctx);
  assert.equal(notices.filter((s) => s.includes("Wait for loading")).length, 3);
  assert.deepEqual(messages, [messages[0], messages[0]]);
  assert.ok(existsSync(old));
  restricted = true;
  for (const view of ["archived", "all"]) {
    closed = false;
    await commands.get("sessions")!(view, ctx);
    assert.ok(closed);
  }
  const load = SessionCatalog.prototype.load;
  try {
    SessionCatalog.prototype.load = async () => {
      throw new Error("failed test load");
    };
    closed = false;
    await commands.get("sessions")!("active", ctx);
    assert.ok(notices.some((n) => n.includes("failed test load")));
    assert.ok(closed);
  } finally {
    SessionCatalog.prototype.load = load;
  }
  restricted = false;
  closed = false;
  cancel = true;
  await commands.get("sessions")!("active", ctx);
  assert.equal(messages.length, 2);
  assert.ok(existsSync(old));
  accepted = true;
  await archive("2025-01-01", ctx);
  assert.ok(!existsSync(old));
  assert.equal(messages.length, 3);
  await archive("", ctx);
  assert.ok(readPending().current);
});

interface HarnessNotice {
  message: string;
  type?: string;
}
function createArchiveCommand() {
  const commands = new Map<string, Function>();
  plugin({
    registerCommand: (name: string, c: { handler: Function }) =>
      commands.set(name, c.handler),
    on() {},
    registerTool() {},
  } as unknown as ExtensionAPI);
  return commands.get("archive")!;
}
function createTuiHarness(
  options: {
    confirm?: (title: string, message: string) => boolean | Promise<boolean>;
    current?: () => string | undefined;
    onPanel?: (panel: BatchProgressPanel<any>, index: number) => void;
    deferRender?: (index: number) => boolean;
    width?: number;
  } = {},
) {
  const renderWidth = options.width ?? 120;
  const confirmMessages: string[] = [];
  const confirmTitles: string[] = [];
  let confirmCount = 0;
  const notices: HarnessNotice[] = [];
  const statuses: Array<[string, string | undefined]> = [];
  const frames: string[] = [];
  const initialFrames: string[] = [];
  const panels: BatchProgressPanel<any>[] = [];
  const ctx = {
    cwd: "/example",
    hasUI: true,
    mode: "tui",
    sessionManager: {
      getSessionFile: () => options.current?.(),
      getSessionId: () => "current",
    },
    ui: {
      notify: (message: string, type?: string) => notices.push({ message, type }),
      confirm: async (title: string, message: string) => {
        confirmCount++;
        confirmTitles.push(title);
        confirmMessages.push(message);
        return options.confirm ? await options.confirm(title, message) : true;
      },
      setStatus: (key: string, text: string | undefined) =>
        statuses.push([key, text]),
      custom: (factory: Function) =>
        new Promise((resolve, reject) => {
          const theme = {
            fg: (_: string, s: string) => s,
            bg: (_: string, s: string) => s,
            bold: (s: string) => s,
          };
          const keybindings = {
            matches: (s: string, k: string) =>
              s === "\x1b" && k === "tui.select.cancel",
          };
          let component: any;
          const tui = {
            requestRender: () => {
              if (component)
                frames.push(component.render(renderWidth).join("\n"));
            },
          };
          try {
            component = factory(tui, theme, keybindings, (value: unknown) =>
              resolve(value),
            );
          } catch (error) {
            reject(error);
            return;
          }
          if (component instanceof BatchProgressPanel) {
            const index = panels.length;
            panels.push(component);
            if (!options.deferRender?.(index)) {
              const initial = component.render(renderWidth).join("\n");
              frames.push(initial);
              initialFrames.push(initial);
            }
            options.onPanel?.(component, index);
          } else resolve(null);
        }),
    },
  };
  return {
    ctx,
    confirmMessages,
    confirmTitles,
    notices,
    statuses,
    frames,
    initialFrames,
    panels,
    confirmCount: () => confirmCount,
  };
}
function createRpcHarness(options: { confirm: boolean; withStatus?: boolean }) {
  const confirmMessages: string[] = [];
  let confirmCount = 0;
  let customCount = 0;
  const notices: HarnessNotice[] = [];
  const statuses: Array<[string, string | undefined]> = [];
  const ctx = {
    cwd: "/example",
    hasUI: true,
    mode: "rpc",
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => "current",
    },
    ui: {
      notify: (message: string, type?: string) => notices.push({ message, type }),
      confirm: async (_title: string, message: string) => {
        confirmCount++;
        confirmMessages.push(message);
        return options.confirm;
      },
      ...(options.withStatus === false
        ? {}
        : {
            setStatus: (key: string, text: string | undefined) =>
              statuses.push([key, text]),
          }),
      custom: async () => {
        customCount++;
        return undefined;
      },
    },
  };
  return {
    ctx,
    confirmMessages,
    notices,
    statuses,
    confirmCount: () => confirmCount,
    customCount: () => customCount,
  };
}
function fakeRemote(dir: string) {
  const cli = join(dir, "rclone");
  copyFileSync(join(import.meta.dirname, "fixtures/fake-rclone.mjs"), cli);
  chmodSync(cli, 0o755);
  Object.assign(process.env, {
    PATH: dir + ":" + process.env.PATH,
    PI_SESSIONS_ARCHIVE_DIR: "rclone://nas/test",
    FAKE_RCLONE_LOG: join(dir, "log"),
    FAKE_RCLONE_ROOT: join(dir, "remote"),
  });
  mkdirSync(process.env.FAKE_RCLONE_ROOT!);
}
async function waitFor(predicate: () => boolean, timeoutMs = 15_000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs)
      throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("TUI progress panel renders first frame, counts, actions and local confirmation wording", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const a = add("a");
  const b = add("b");
  let panelsAtConfirm = -1;
  const h = createTuiHarness({
    confirm: async () => {
      panelsAtConfirm = h.panels.length;
      await new Promise((resolve) => setTimeout(resolve, 1100));
      return true;
    },
  });
  const running = archive("2025-01-01", h.ctx);
  assert.equal(h.panels.length, 1);
  const firstFrame = h.frames[0]!;
  assert.match(firstFrame, /Preparing batch/);
  assert.match(firstFrame, /0s/);
  assert.ok(PROGRESS_FRAMES.some((frame) => firstFrame.includes(frame)));
  assert.doesNotMatch(firstFrame, /files|directories|trees/);
  await running;
  assert.equal(h.confirmCount(), 1);
  assert.equal(panelsAtConfirm, 1);
  assert.equal(h.initialFrames.length, 2);
  assert.match(h.initialFrames[1]!, /Starting archive/);
  assert.match(h.initialFrames[1]!, /0s/);
  assert.equal(h.confirmTitles[0], "Archive sessions?");
  const message = h.confirmMessages[0]!;
  assert.match(message, /^Scope: \/example/m);
  assert.match(message, /^Before: /m);
  assert.match(message, /^Archive: /m);
  assert.match(message, /2 trees, 2 sessions/);
  assert.match(message, /Other Pi instances may have idle sessions open/);
  assert.doesNotMatch(message, /local candidate upper bound/);
  assert.ok(!existsSync(a) && !existsSync(b));
  assert.ok(
    h.frames.some(
      (frame) =>
        frame.includes("Scanning") &&
        /0\/1 directories|1\/1 directories/.test(frame),
    ),
  );
  assert.ok(
    h.frames.some((frame) => frame.includes("Scanning") && frame.includes("files")),
  );
  assert.ok(h.frames.some((frame) => frame.includes("Verifying")));
  assert.ok(
    h.frames.some(
      (frame) =>
        frame.includes("Archiving locally") &&
        frame.includes("trees") &&
        frame.includes("tree 1/2"),
    ),
  );
  assert.ok(
    h.frames.some(
      (frame) => frame.includes("Tree complete") && frame.includes("1/2 trees"),
    ),
  );
  assert.ok(
    h.frames.some(
      (frame) => frame.includes("Tree complete") && frame.includes("2/2 trees"),
    ),
  );
});

test("TUI keeps Archiving locally displayed through the local write handoff", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const a = add("a");
  const h = createTuiHarness({ confirm: async () => true });
  await archive("2025-01-01", h.ctx);
  assert.ok(!existsSync(a));
  let lastArchiving = -1;
  let lastVerify = -1;
  let lastTargetCheck = -1;
  let archivingCount = 0;
  h.frames.forEach((frame, index) => {
    if (frame.includes("Archiving locally")) {
      lastArchiving = index;
      archivingCount++;
    }
    if (frame.includes("Verifying")) lastVerify = index;
    if (frame.includes("Checking target")) lastTargetCheck = index;
  });
  assert.ok(archivingCount >= 2, `frames=${JSON.stringify(h.frames)}`);
  assert.ok(lastArchiving > lastVerify);
  assert.ok(lastArchiving > lastTargetCheck);
  assert.match(h.frames[lastArchiving]!, /Archiving locally/);
  assert.match(h.frames[lastArchiving]!, /tree 1\/1/);
});

test("rclone confirmation states the local candidate upper bound and cancel does not query or write", async (t) => {
  const { dir, add } = fixture(t);
  const archive = createArchiveCommand();
  fakeRemote(dir);
  const a = add("a");
  const h = createTuiHarness({ confirm: async () => false });
  await archive("2025-01-01", h.ctx);
  assert.equal(h.confirmCount(), 1);
  const message = h.confirmMessages[0]!;
  assert.match(message, /1 trees, 1 sessions/);
  assert.match(message, /local candidate upper bound/i);
  assert.match(message, /not verified yet/i);
  assert.match(message, /actual archived count may be lower/i);
  assert.ok(existsSync(a));
  assert.equal(existsSync(join(dir, "log")), false);
});

test("execution panel animates and counts during upload, stops on Esc and reports remaining", async (t) => {
  const { dir, add } = fixture(t);
  const archive = createArchiveCommand();
  fakeRemote(dir);
  Object.assign(process.env, {
    FAKE_RCLONE_SLEEP_COMMAND: "copyto",
    FAKE_RCLONE_SLEEP_MATCH: "_a.jsonl",
    FAKE_RCLONE_SLEEP_MS: "2200",
  });
  const a = add("a");
  const b = add("b");
  const h = createTuiHarness({ confirm: async () => true });
  const running = archive("2025-01-01", h.ctx);
  await waitFor(
    () =>
      h.panels.length >= 2 &&
      h.panels[1]!.render(120).join("\n").includes("Uploading"),
  );
  const panel = h.panels[1]!;
  const initial = panel.render(120).join("\n");
  assert.match(initial, /Uploading/);
  assert.match(initial, /0\/2 trees/);
  assert.match(initial, /tree 1\/2/);
  const spinners = new Set<string>();
  let maxElapsed = 0;
  const deadline = Date.now() + 1150;
  while (Date.now() < deadline) {
    const frame = panel.render(120).join("\n");
    const spinner = PROGRESS_FRAMES.find((candidate) =>
      frame.includes(candidate),
    );
    if (spinner) spinners.add(spinner);
    const elapsed = /\u00b7 (\d+)s/.exec(frame);
    if (elapsed) maxElapsed = Math.max(maxElapsed, Number(elapsed[1]));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(spinners.size >= 2);
  assert.ok(maxElapsed >= 1);
  panel.handleInput("\x1b");
  const lines = panel.render(120);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /Uploading/);
  assert.match(lines[0]!, /0\/2 trees/);
  assert.match(lines[1]!, /Stopping: no new trees will start/);
  await running;
  const final = h.notices.at(-1)!;
  assert.match(final.message, /completed 1/);
  assert.match(final.message, /failed 0/);
  assert.match(final.message, /not attempted 1/);
  assert.ok(!existsSync(a) && existsSync(b));
});

test("execute panel Esc before work starts reports all approved trees as not attempted", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const a = add("a");
  const b = add("b");
  const h = createTuiHarness({
    confirm: async () => true,
    onPanel: (panel, index) => {
      if (index === 1) panel.handleInput("\x1b");
    },
  });
  await archive("2025-01-01", h.ctx);
  assert.equal(h.confirmCount(), 1);
  const final = h.notices.at(-1)!;
  assert.match(final.message, /completed 0/);
  assert.match(final.message, /not attempted 2/);
  assert.ok(existsSync(a) && existsSync(b));
});

test("preview Esc cancels before confirm and discards late results", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const a = add("a");
  const first = createTuiHarness({
    confirm: async () => {
      throw new Error("confirm should not be called");
    },
  });
  const firstRun = archive("2025-01-01", first.ctx);
  assert.equal(first.panels.length, 1);
  first.panels[0]!.handleInput("\x1b");
  await firstRun;
  assert.equal(first.confirmCount(), 0);
  assert.ok(existsSync(a));
  assert.equal(first.notices.filter((notice) => notice.type === "error").length, 0);

  const second = createTuiHarness({
    confirm: async () => {
      throw new Error("confirm should not be called");
    },
  });
  const secondRun = archive("2025-01-01", second.ctx);
  assert.equal(second.panels.length, 1);
  setTimeout(() => second.panels[0]!.handleInput("\x1b"), 20);
  await secondRun;
  assert.equal(second.confirmCount(), 0);
  assert.ok(existsSync(a));
  assert.equal(second.notices.filter((notice) => notice.type === "error").length, 0);

  let resolveWork!: (value: string) => void;
  let outcome: unknown;
  const panel = new BatchProgressPanel<string>({
    phase: "preview",
    tui: { requestRender() {} },
    keybindings: {
      matches: (data: string, key: string) =>
        data === "\x1b" && key === "tui.select.cancel",
    },
    done: (result) => {
      outcome = result;
    },
    start: () =>
      new Promise<string>((resolve) => {
        resolveWork = resolve;
      }),
    onStop: () => {},
    now: () => 0,
  });
  t.after(() => panel.dispose());
  assert.match(panel.render(80)[0]!, /Preparing batch/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  panel.handleInput("\x1b");
  resolveWork("late result");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(outcome, { kind: "cancelled" });
  panel.dispose();
});

test("progress panels defer work until first render, including warm execution", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const a = add("a");
  const b = add("b");
  const h = createTuiHarness({
    confirm: async () => true,
    deferRender: () => true,
  });
  const running = archive("2025-01-01", h.ctx);
  assert.equal(h.panels.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(h.confirmCount(), 0);
  assert.equal(h.initialFrames.length, 0);
  assert.ok(existsSync(a) && existsSync(b));
  const previewFirst = h.panels[0]!.render(80).join("\n");
  assert.match(previewFirst, /Preparing batch/);
  await waitFor(() => h.panels.length >= 2);
  assert.equal(h.confirmCount(), 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(existsSync(a) && existsSync(b));
  const executeFirst = h.panels[1]!.render(80).join("\n");
  assert.match(executeFirst, /Starting archive/);
  await running;
  const final = h.notices.at(-1)!;
  assert.match(final.message, /completed 2/);
  assert.ok(!existsSync(a) && !existsSync(b));
});

test("pre-start Esc before first render cancels preview without starting work", async () => {
  let starts = 0;
  let stops = 0;
  let outcome: unknown;
  const panel = new BatchProgressPanel<string>({
    phase: "preview",
    tui: { requestRender() {} },
    keybindings: { matches: () => false },
    done: (result) => {
      outcome = result;
    },
    start: () => {
      starts++;
      return new Promise<string>(() => {});
    },
    onStop: () => {
      stops++;
    },
  });
  panel.handleInput("\x1b");
  assert.deepEqual(outcome, { kind: "cancelled" });
  assert.equal(stops, 1);
  const lines = panel.render(80);
  assert.match(stripTerminalSequences(lines[0]!), /Preparing batch/);
  assert.match(stripTerminalSequences(lines[1]!), /Stopping: no new trees will start/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(starts, 0);
  panel.dispose();
});

test("progress panel does not start work before first render", async (t) => {
  let starts = 0;
  let resolveWork!: () => void;
  let outcome: unknown;
  const panel = new BatchProgressPanel<void>({
    phase: "execute",
    tui: { requestRender() {} },
    keybindings: { matches: () => false },
    done: (result) => {
      outcome = result;
    },
    start: () => {
      starts++;
      return new Promise<void>((resolve) => {
        resolveWork = resolve;
      });
    },
    onStop: () => {},
  });
  t.after(() => panel.dispose());
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(starts, 0);
  const first = panel.render(80);
  assert.match(first[0]!, /Starting archive/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(starts, 1);
  resolveWork();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(outcome, { kind: "done", result: undefined });
});

test("deferred execute panel pre-start Esc reports remaining after first render", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const a = add("a");
  const b = add("b");
  const h = createTuiHarness({
    confirm: async () => true,
    deferRender: (index) => index === 1,
    onPanel: (panel, index) => {
      if (index === 1) panel.handleInput("\x1b");
    },
  });
  const running = archive("2025-01-01", h.ctx);
  await waitFor(() => h.panels.length >= 2);
  assert.equal(h.confirmCount(), 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(existsSync(a) && existsSync(b));
  const first = h.panels[1]!.render(80).join("\n");
  assert.match(first, /Starting archive/);
  assert.match(first, /Stopping: no new trees will start/);
  await running;
  const final = h.notices.at(-1)!;
  assert.match(final.message, /completed 0/);
  assert.match(final.message, /not attempted 2/);
  assert.ok(existsSync(a) && existsSync(b));
});

test("progress panel adapts multiline layout to width and re-renders on resize", async (t) => {
  let progress!: BatchProgressListener;
  let resolveWork!: () => void;
  let outcome: unknown;
  const panel = new BatchProgressPanel<void>({
    phase: "execute",
    tui: { requestRender() {} },
    keybindings: { matches: () => false },
    done: (result) => {
      outcome = result;
    },
    start: (listener) => {
      progress = listener;
      return new Promise<void>((resolve) => {
        resolveWork = resolve;
      });
    },
    onStop: () => {},
    now: () => 1000,
  });
  t.after(() => panel.dispose());
  assert.match(panel.render(80)[0]!, /Starting archive/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  progress({
    phase: "execute",
    action: "remote-parents",
    unit: "tree",
    completed: 0,
    total: 2,
    treeIndex: 1,
    treeTotal: 2,
  });
  const wide = panel.render(120);
  assert.equal(wide.length, 1);
  assert.ok(visibleWidth(wide[0]!) <= 120);
  assert.match(
    stripTerminalSequences(wide[0]!),
    /Checking remote parents · 0\/2 trees · tree 1\/2 · 0s/,
  );
  const fortyRunning = panel.render(40);
  assert.equal(fortyRunning.length, 2);
  assert.ok(fortyRunning.every((line) => visibleWidth(line) <= 40));
  const runningText = fortyRunning
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(runningText, /Checking remote parents/);
  assert.match(runningText, /0\/2 trees/);
  assert.match(runningText, /tree 1\/2/);
  assert.match(runningText, /0s/);
  assert.ok(PROGRESS_FRAMES.some((frame) => runningText.includes(frame)));
  panel.handleInput("\x1b");
  const stopWide = panel.render(120);
  assert.equal(stopWide.length, 2);
  assert.match(
    stripTerminalSequences(stopWide[0]!),
    /Checking remote parents · 0\/2 trees · tree 1\/2 · 0s/,
  );
  assert.match(
    stripTerminalSequences(stopWide[1]!),
    /Stopping: no new trees will start/,
  );
  const forty = panel.render(40);
  assert.equal(forty.length, 3);
  assert.ok(forty.every((line) => visibleWidth(line) <= 40));
  const fortyText = forty.map((line) => stripTerminalSequences(line));
  const fortyJoined = fortyText.join("\n");
  assert.match(fortyJoined, /Checking remote parents/);
  assert.match(fortyJoined, /0\/2 trees/);
  assert.match(fortyJoined, /tree 1\/2/);
  assert.match(fortyJoined, /0s/);
  assert.equal(fortyText.at(-1), "Stopping: no new trees will start");
  assert.ok(PROGRESS_FRAMES.some((frame) => fortyJoined.includes(frame)));
  const narrow = panel.render(8);
  assert.equal(narrow.length, 4);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 8));
  const narrowText = narrow.map((line) => stripTerminalSequences(line));
  assert.match(narrowText[0]!, /Che/);
  assert.match(narrowText[1]!, /0\/2/);
  assert.equal(narrowText[2], "0s");
  assert.match(narrowText[3]!, /Stopp/);
  for (const width of [4, 1]) {
    const tiny = panel.render(width);
    assert.ok(tiny.length >= 2);
    for (const line of tiny) assert.ok(visibleWidth(line) <= width);
    assert.ok(
      tiny.some((line) => stripTerminalSequences(line).includes(".")),
    );
  }
  const resized = panel.render(120);
  assert.equal(resized.length, 2);
  assert.match(
    stripTerminalSequences(resized[0]!),
    /Checking remote parents · 0\/2 trees · tree 1\/2 · 0s/,
  );
  assert.match(
    stripTerminalSequences(resized[1]!),
    /Stopping: no new trees will start/,
  );
  resolveWork();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(outcome, { kind: "done", result: undefined });
});

test("narrow preview verify renders scope, counts, terminal and advancing elapsed", async (t) => {
  let progress!: BatchProgressListener;
  let resolveWork!: () => void;
  let outcome: unknown;
  let now = 1000;
  const panel = new BatchProgressPanel<void>({
    phase: "preview",
    tui: { requestRender() {} },
    keybindings: { matches: () => false },
    done: (result) => {
      outcome = result;
    },
    start: (listener) => {
      progress = listener;
      return new Promise<void>((resolve) => {
        resolveWork = resolve;
      });
    },
    onStop: () => {},
    now: () => now,
  });
  t.after(() => panel.dispose());
  const first = panel.render(40);
  assert.equal(first.length, 1);
  assert.match(stripTerminalSequences(first[0]!), /Preparing batch/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const dir = "/sessions/--example--";
  const event = (completed: number, treeIndex: number): BatchProgressEvent => ({
    phase: "preview",
    action: "verify",
    unit: "tree",
    completed,
    total: 2,
    treeIndex,
    treeTotal: 2,
    path: dir,
  });
  const check = (
    expectedCompleted: number,
    expectedTree: number,
    expectedSeconds: number,
  ) => {
    const raw = panel.render(40);
    assert.ok(raw.every((line) => visibleWidth(line) <= 40));
    const text = raw
      .map((line) => stripTerminalSequences(line))
      .join("\n");
    assert.match(text, /Verifying --example--/);
    assert.match(text, new RegExp(`${expectedCompleted}/2 trees`));
    assert.match(text, new RegExp(`tree ${expectedTree}/2`));
    assert.match(text, new RegExp(`${expectedSeconds}s`));
    assert.ok(PROGRESS_FRAMES.some((frame) => text.includes(frame)));
  };
  progress(event(0, 1));
  check(0, 1, 0);
  progress(event(1, 2));
  await new Promise((resolve) => setTimeout(resolve, 120));
  check(1, 2, 0);
  progress(event(2, 2));
  check(2, 2, 0);
  now += 1100;
  check(2, 2, 1);
  resolveWork();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(outcome, { kind: "done", result: undefined });
});

test("narrow TUI renders preview verify scope, totals and terminal before confirmation", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  add("a");
  add("b");
  const h = createTuiHarness({ confirm: async () => false, width: 40 });
  await archive("2025-01-01", h.ctx);
  assert.equal(h.confirmCount(), 1);
  for (const frame of h.frames)
    for (const line of frame.split("\n"))
      assert.ok(visibleWidth(line) <= 40, `width: ${JSON.stringify(line)}`);
  const verifyFrames = h.frames.filter((frame) =>
    frame.includes("Verifying"),
  );
  assert.ok(verifyFrames.length >= 2);
  const joined = verifyFrames.join("\n");
  assert.match(joined, /Verifying --example--/);
  assert.match(joined, /0\/2 trees/);
  assert.match(joined, /2\/2 trees/);
  assert.match(joined, /tree 2\/2/);
});

test("progress panel formats units, unknown totals, coalesces counts and separates stop state", async (t) => {
  let progress!: BatchProgressListener;
  let resolveWork!: () => void;
  let stops = 0;
  let outcome: unknown;
  let now = 1000;
  const panel = new BatchProgressPanel<void>({
    phase: "execute",
    tui: { requestRender() {} },
    keybindings: { matches: () => false },
    done: (result) => {
      outcome = result;
    },
    start: (listener) => {
      progress = listener;
      return new Promise<void>((resolve) => {
        resolveWork = resolve;
      });
    },
    onStop: () => {
      stops++;
    },
    now: () => now,
  });
  t.after(() => panel.dispose());
  assert.match(panel.render(80)[0]!, /Starting archive/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  progress({
    phase: "execute",
    action: "verify",
    unit: "tree",
    completed: 0,
    treeIndex: 1,
    treeTotal: 2,
  });
  assert.match(panel.render(80)[0]!, /0 trees/);
  progress({
    phase: "execute",
    action: "verify",
    unit: "tree",
    completed: 1,
    treeIndex: 1,
    treeTotal: 2,
  });
  assert.match(panel.render(80)[0]!, /0 trees/);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.match(panel.render(80)[0]!, /1 tree · tree 1\/2/);
  assert.doesNotMatch(panel.render(80)[0]!, /1\/\d+ trees/);
  progress({
    phase: "execute",
    action: "verify",
    unit: "tree",
    completed: 2,
    total: 2,
    treeIndex: 2,
    treeTotal: 2,
  });
  assert.match(panel.render(80)[0]!, /2\/2 trees/);
  panel.handleInput("\x1b");
  const lines = panel.render(80);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /Verifying/);
  assert.match(lines[1]!, /Stopping: no new trees will start/);
  now += 1500;
  assert.match(panel.render(80)[0]!, /1s/);
  resolveWork();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(outcome, { kind: "done", result: undefined });
  assert.equal(stops, 1);
});

test("progress panel dispose clears timers and requests stop once", async (t) => {
  let stops = 0;
  let renders = 0;
  let progress!: BatchProgressListener;
  const panel = new BatchProgressPanel<void>({
    phase: "execute",
    tui: {
      requestRender: () => {
        renders++;
      },
    },
    keybindings: { matches: () => false },
    done: () => {
      throw new Error("done should not be called after dispose");
    },
    start: (listener) => {
      progress = listener;
      return new Promise<void>(() => {});
    },
    onStop: () => {
      stops++;
    },
  });
  t.after(() => panel.dispose());
  assert.match(panel.render(80)[0]!, /Starting archive/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  panel.dispose();
  panel.dispose();
  assert.equal(stops, 1);
  const before = renders;
  progress({ phase: "execute", action: "verify", unit: "tree", completed: 1, total: 2 });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(renders, before);
});

test("RPC without custom factory confirms once, rejects without writing and clears status", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const old = add("old");
  const h = createRpcHarness({ confirm: false });
  await archive("2025-01-01", h.ctx);
  assert.equal(h.customCount(), 1);
  assert.equal(h.confirmCount(), 1);
  assert.match(h.confirmMessages[0]!, /1 trees, 1 sessions/);
  assert.ok(existsSync(old));
  assert.equal(h.notices.length, 0);
  assert.equal(h.statuses.at(-1)?.[1], undefined);
  assert.ok(
    h.statuses.some(
      ([key, text]) => key === "pi-sessions-batch" && text === "Preparing batch...",
    ),
  );
  assert.ok(
    h.statuses.some(([, text]) => text === "Awaiting confirmation..."),
  );
});

test("RPC without custom factory executes after one confirmation and reports stages and result", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const old = add("old");
  const h = createRpcHarness({ confirm: true });
  await archive("2025-01-01", h.ctx);
  assert.equal(h.customCount(), 1);
  assert.equal(h.confirmCount(), 1);
  assert.ok(!existsSync(old));
  assert.ok(h.statuses.some(([, text]) => text === "Preparing batch..."));
  assert.ok(h.statuses.some(([, text]) => text === "Starting archive..."));
  assert.ok(
    h.statuses.some(
      ([, text]) =>
        typeof text === "string" &&
        /Scanning|Verifying|Archiving locally/.test(text),
    ),
  );
  assert.equal(h.statuses.at(-1)?.[1], undefined);
  const final = h.notices.at(-1)!;
  assert.match(final.message, /completed 1/);
  assert.match(final.message, /not attempted 0/);
  assert.equal(final.type, "info");
});

test("RPC without setStatus falls back to stage notifications", async (t) => {
  const { add } = fixture(t);
  const archive = createArchiveCommand();
  const old = add("old");
  const h = createRpcHarness({ confirm: true, withStatus: false });
  await archive("2025-01-01", h.ctx);
  assert.equal(h.confirmCount(), 1);
  assert.ok(!existsSync(old));
  assert.ok(h.notices.some((notice) => notice.message === "Preparing batch..."));
  assert.ok(h.notices.some((notice) => notice.message === "Starting archive..."));
  assert.ok(
    h.notices.some((notice) =>
      /Scanning|Verifying|Archiving locally/.test(notice.message),
    ),
  );
  assert.ok(
    h.notices.some((notice) => /Trees: completed 1/.test(notice.message)),
  );
});
