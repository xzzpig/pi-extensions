import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { registerMove } from "../../src/fork/move/command.ts";
import { pickInTui } from "../../src/fork/pick-in-tui.ts";
import { loadSessions } from "../../src/sessions.ts";
import { fixture } from "./move-fixture.ts";

test("命令和 Ctrl+G 以运行时仓库补全、预览，不依赖原目录", async (t) => {
  const { base, target, source, dir } = fixture(t);
  const a = base + "/a",
    b = base + "/b";
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { stdio: "pipe" },
    );
  git("init", "-b", "alpha", a);
  git("init", "-b", "beta", b);
  git("-C", b, "commit", "--allow-empty", "-m", "init");
  git("-C", b, "worktree", "add", "-b", "feature/foo", target);
  const original = process.cwd();
  process.chdir(a);
  t.after(() => process.chdir(original));
  let start!: Function,
    command!: {
      handler: Function;
      getArgumentCompletions: (
        prefix: string,
      ) => { value: string; label: string }[];
    };
  const pi = {
    on: (event: string, fn: Function) => {
      assert.equal(event, "session_start");
      start = fn;
    },
    registerCommand: (_: string, c: typeof command) => {
      command = c;
    },
  } as unknown as ExtensionAPI;
  registerMove(pi);
  const values = (prefix: string) =>
    command.getArgumentCompletions(prefix).map((x) => x.value);
  assert.deepEqual(values("$w"), []);
  start({}, { cwd: a });
  assert.deepEqual(values("$w"), ["$worktree:alpha"]);
  start({}, { cwd: b });
  const branch = "$worktree:feature/foo";
  assert.deepEqual(values("$"), ["$main-worktree", "$worktree:beta", branch]);
  assert.deepEqual(values("--family $w"), [
    "--family $worktree:beta",
    "--family " + branch,
  ]);
  const theme = {
    fg: (_: string, s: string) => s,
    bg: (_: string, s: string) => s,
    bold: (s: string) => s,
  };
  let listing = false,
    fail = false;
  const ctx = {
    cwd: b,
    mode: "tui",
    hasUI: true,
    sessionManager: {
      getSessionFile: () => (listing ? undefined : source),
      getSessionId: () => (listing ? "other" : "p"),
      getLeafId: () => "entry",
    },
    ui: {
      notify: () => {},
      custom: (factory: Function) =>
        new Promise((done, reject) => {
          let ready = false;
          const dialog = factory(
            { requestRender: () => setImmediate(check) },
            theme,
            {
              matches: (data: string, id: string) =>
                (data === "\t" && id === "tui.input.tab") ||
                (data === "\x1b" && id.includes("cancel")),
            },
            done,
          );
          const frame = () => dialog.render(240).join("\n");
          const key = (s: string) => dialog.handleInput(s);
          function check() {
            if (ready) return;
            try {
              if (listing) {
                if (frame().includes("Loading") || !frame().includes("ctrl+g"))
                  return;
                if (frame().includes("Current Folder)")) {
                  key("\t");
                  return;
                }
                key("\x07");
                if (!frame().includes("目标目录")) return;
                key("$");
                for (const expected of [
                  "$main-worktree",
                  "$worktree:beta",
                  branch,
                  "$main-worktree",
                  "$worktree:beta",
                  branch,
                ]) {
                  key("\t");
                  assert.ok(
                    frame()
                      .replace(/\x1b_pi:[^\x07]*\x07/g, "")
                      .includes(expected),
                    frame(),
                  );
                }
                key("\r");
              }
              ready = true;
              if (fail) assert.match(frame(), /找不到检出/);
              else assert.ok(frame().includes("→ " + target), frame());
              key("\x1b");
              if (listing) key("\x1b");
            } catch (e) {
              reject(e);
            }
          }
          check();
          setTimeout(() => reject(Error("未完成")), 4000).unref();
        }),
    },
  } as unknown as ExtensionCommandContext;
  await command.handler("--family " + branch, ctx);
  fail = true;
  await command.handler("$worktree:alpha", ctx);
  fail = false;
  listing = true;
  await pickInTui(
    pi,
    ctx,
    await loadSessions("all", b, { sources: ["live"] }),
    "active",
  );
  assert.ok(existsSync(source) && !existsSync(dir));
});
