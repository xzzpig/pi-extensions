import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { fixture, traceMoveIO } from "./move-fixture.ts";
import { MoveDialog } from "../../src/fork/move/ui.ts";
import { registerMove } from "../../src/fork/move/command.ts";
import { runSessions } from "../../src/commands.ts";
import { cwdDirName } from "../../src/paths.ts";
import { setReadProbe } from "../../src/fork/io-probe.ts";
import { loadSessions } from "../../src/sessions.ts";
const theme = {
  fg: (_: string, x: string) => x,
  bg: (_: string, x: string) => x,
  bold: (x: string) => x,
};
test("命令 family 预选仍确认，tree 警告、根重叠及归档拒绝", async (t) => {
  const { req, root, source, dir } = fixture(t);
  let handler!: Function;
  registerMove({
    on() {},
    registerCommand: (_name: string, options: { handler: Function }) =>
      (handler = options.handler),
  } as unknown as ExtensionAPI);
  const calls = traceMoveIO(t);
  let leaf: string | undefined;
  let overlap = false;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: req.target,
    sessionManager: {
      getSessionFile: () => source,
      getSessionId: () => "p",
      getLeafId: () => leaf,
    },
    ui: {
      custom: (factory: Function) =>
        new Promise((done) => {
          const dialog = factory({ requestRender() {} }, theme, {}, done);
          const text = dialog.render(150).join("\n");
          if (overlap) assert.match(text, /overlap/);
          else {
            assert.match(text, /确认迁移.*整个家族/);
            assert.equal(text.includes("/tree"), leaf !== "entry");
            assert.match(text, /重启 Pi/);
            assert.doesNotMatch(
              text,
              /永久|不可撤销|归档引用|请关闭|随迁文件 0/,
            );
          }
          dialog.handleInput("\x1b");
        }),
    },
  } as unknown as ExtensionCommandContext;
  assert.throws(
    () => new MoveDialog(ctx, { archived: true } as never, () => {}),
    /先恢复/,
  );
  await handler("--family " + req.target, ctx);
  for (leaf of ["entry", "other"]) await handler("--family " + req.target, ctx);
  assert.ok(
    !calls.some(
      (x) => x.includes("sessions-archive") || x.includes(".meta.json"),
    ),
  );
  calls.length = 0;
  overlap = true;
  process.env.PI_SESSIONS_ARCHIVE_DIR = root;
  await handler(req.target, ctx);
  assert.deepEqual(calls, []);
  assert.ok(fs.existsSync(source) && !fs.existsSync(dir));
});
test("列表局部迁移取消、重叠保护、确认关闭及重开", async (t) => {
  const { root, target, add, dir } = fixture(t);
  const cwd = "/deleted-worktree";
  const source = add(
    cwdDirName(cwd) + "/renamed",
    "team_transcript",
    undefined,
    "",
    cwd,
  );
  add(cwdDirName(cwd) + "/renamed/forks/run/c", "nested", source, "", cwd);
  const notes: string[] = [];
  const calls = traceMoveIO(t);
  let baseline = 0;
  const oldPath = process.env.PATH;
  const marker = target + "/called";
  fs.writeFileSync(target + "/rclone", `#!/bin/sh\ntouch ${marker}\nexit 1`, {
    mode: 0o755,
  });
  process.env.PATH = target + ":" + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  const reads: string[] = [];
  t.after(setReadProbe((e) => reads.push(e.path)));
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd,
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => "other",
    },
    ui: {
      notify: (s: string) => notes.push(s),
      custom: (factory: Function) =>
        new Promise((done, reject) => {
          let picker: {
            render(width: number): string[];
            handleInput(key: string): void;
          };
          let ready = false;
          const frame = () => picker.render(160).join("\n");
          const key = (k: string) => picker.handleInput(k);
          const tick = () => {
            if (ready) return;
            try {
              const text = frame();
              if (text.includes("Loading") || !text.includes("ctrl+g")) return;
              calls.length = 0;
              baseline = reads.length;
              key("\x07");
              if (!frame().includes("目标目录")) return;
              ready = true;
              const count = reads.length;
              key("\x1b");
              assert.ok(fs.existsSync(source) && !fs.existsSync(dir));
              assert.equal(reads.length, count);
              process.env.PI_SESSIONS_ARCHIVE_DIR = root;
              key("\x07");
              for (const c of target) key(c);
              key("\r");
              assert.match(frame(), /overlap/);
              key("\x1b");
              assert.deepEqual(calls, []);
              process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://fake/bucket";
              key("\x07");
              for (const c of target) key(c);
              key("\r");
              assert.match(frame(), /断链/);
              key("\t");
              assert.match(frame(), /整个家族/);
              key("\r");
              assert.match(frame(), /Enter 迁移 · Esc 取消/);
              assert.doesNotMatch(
                frame(),
                /永久|不可撤销|归档引用|请关闭|不重启|伴生产物 0|随迁文件 0/,
              );
              key("\r");
              assert.equal(reads.length, count);
            } catch (e) {
              reject(e);
            }
          };
          picker = factory(
            { requestRender: () => setImmediate(tick) },
            theme,
            { matches: () => false },
            done,
          );
          frame();
          setTimeout(() => reject(Error("未完成: " + frame())), 5000).unref();
        }),
    },
  } as unknown as ExtensionCommandContext;
  await runSessions({} as ExtensionAPI, ctx, "active");
  assert.equal(reads.length, baseline);
  assert.ok(!fs.existsSync(marker));
  assert.ok(calls.some((c) => c.startsWith("linkSync:")));
  assert.ok(
    !calls.some(
      (c) => c.includes("sessions-archive") || c.includes(".meta.json"),
    ),
  );
  assert.match(notes.join(), /已迁移 2/);
  assert.ok(!fs.existsSync(source));
  const rows = await loadSessions("current", target, { sources: ["live"] });
  assert.deepEqual(
    rows.map((r) => r.info.id),
    ["team_transcript"],
  );
  assert.equal(
    fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).length,
    1,
  );
});
test("RPC 和无 UI 模式明确拒绝，不能静默取消", async (t) => {
  let handler!: Function;
  registerMove({
    on() {},
    registerCommand: (_name: string, o: { handler: Function }) =>
      (handler = o.handler),
  } as unknown as ExtensionAPI);
  const notes: string[] = [];
  const ctx = {
    sessionManager: { getSessionFile: () => "/persistent" },
    ui: { custom: () => assert.fail(), notify: (s: string) => notes.push(s) },
  };
  await handler("", { ...ctx, hasUI: true, mode: "rpc" });
  assert.match(notes[0], /终端确认/);
  const stderr = t.mock.method(process.stderr, "write", (s: string) => {
    notes.push(s);
    return true;
  });
  try {
    await handler("", { ...ctx, hasUI: false, mode: "print" });
    assert.match(notes[1], /未执行迁移/);
  } finally {
    stderr.mock.restore();
  }
});
