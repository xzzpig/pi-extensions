import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fixture } from "./batch-fixture.ts";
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
          const picker = factory(
            { requestRender() {} },
            theme,
            {
              matches: (s: string, k: string) =>
                s === "\x1b"
                  ? k === "tui.select.cancel"
                  : s === "\x0e" && k === "app.session.toggleNamedFilter",
            },
            () => {
              closed = true;
              resolve(null);
            },
          );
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
