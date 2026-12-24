import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi, onTestFinished } from "vitest";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { registerFlowCommand } from "../src/flow-command.ts";

function fixture(exploring = false) {
  const commands = new Map<
    string,
    Parameters<ExtensionAPI["registerCommand"]>[1]
  >();
  const sendMessage = vi.fn();
  const selectChange =
    vi.fn<
      NonNullable<Parameters<typeof registerFlowCommand>[1]["selectChange"]>
    >();
  const isIdle = vi.fn(() => true);
  const isActivePlan = vi.fn(
    (_ctx: ExtensionCommandContext, _changeId: string) => false,
  );
  const replan = vi.fn(async () => false);
  const explore = vi.fn(),
    planNew = vi.fn(),
    plan = vi.fn(),
    implement = vi.fn(),
    status = vi.fn(async () => "Read only status"),
    resume = vi.fn(async () => "Resume returned"),
    cancel = vi.fn(async () => "Cancel returned");
  registerFlowCommand(
    {
      registerCommand: (name, options) => {
        commands.set(name, options);
      },
      sendMessage,
    },
    {
      explore,
      exploreTransition: () => exploring,
      planNew,
      replan,
      selectChange,
      plan,
      implement,
      status,
      resume,
      cancel,
      isActivePlan,
    },
  );
  const notify = vi.fn();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-flow-"));
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const id of ["change-a", "change-b"])
    fs.mkdirSync(path.join(cwd, "openspec", "changes", id), {
      recursive: true,
    });
  const ctx = {
    cwd,
    hasUI: true,
    ui: { notify },
    isIdle,
  } as unknown as ExtensionCommandContext;
  return {
    commands,
    sendMessage,
    isActivePlan,
    explore,
    planNew,
    replan,
    selectChange,
    isIdle,
    plan,
    implement,
    status,
    resume,
    cancel,
    notify,
    ctx,
    run: (args: string) => commands.get("opsx:flow")!.handler(args, ctx),
  };
}

it("routes only current actions; management notices do not start the model", async () => {
  const f = fixture();
  expect([...f.commands.keys()]).toEqual(["opsx:flow"]);
  await f.run("plan change-a");
  await f.run("implement --direct change-a");
  await f.run("cancel change-a");
  expect(f.plan).toHaveBeenCalledWith("change-a", f.ctx, false);
  expect(f.implement).toHaveBeenCalledWith("--direct change-a", f.ctx);
  expect(f.cancel).toHaveBeenCalledWith(f.ctx, "change-a");
  expect(f.sendMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ content: "Cancel returned" }),
    { triggerTurn: false },
  );
});

it("prevents a second transition while exploration is starting", async () => {
  const f = fixture(true);
  await f.run("plan");
  await f.run("plan change-a");
  await f.run("implement --direct change-a");
  expect(f.planNew).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
  expect(f.implement).not.toHaveBeenCalled();
  expect(f.sendMessage).toHaveBeenCalledTimes(3);
  await f.run("status");
  expect(f.status).toHaveBeenCalledOnce();
});

it("creates missing targets only for explicit IDs in both planning modes", async () => {
  const f = fixture();
  await f.run("plan dev-921-top-unit-approval-rules");
  expect(f.planNew).toHaveBeenCalledExactlyOnceWith(
    f.ctx,
    "dev-921-top-unit-approval-rules",
  );
  expect(f.selectChange).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
  f.selectChange.mockResolvedValue({
    kind: "existing",
    changeId: "missing",
    assertCurrent() {},
  });
  await f.run("plan");
  await f.run("plan --agent");
  expect(f.planNew).toHaveBeenCalledOnce();
  await f.run("plan --agent missing");
  expect(f.planNew).toHaveBeenLastCalledWith(f.ctx, "missing", true);
  expect(f.implement).not.toHaveBeenCalled();
});

it("creates after the explicit new selection; an existing ID skips selection", async () => {
  const f = fixture();
  await f.run("explore  a  b\nsecond line  ");
  expect(f.explore).toHaveBeenCalledExactlyOnceWith(
    " a  b\nsecond line  ",
    f.ctx,
  );
  await f.run("plan  ");
  expect(f.planNew).not.toHaveBeenCalled();
  f.selectChange.mockResolvedValueOnce({
    kind: "new",
    assertCurrent: () => {},
  });
  await f.run("plan  ");
  expect(f.planNew).toHaveBeenCalledExactlyOnceWith(f.ctx);
  expect(f.plan).not.toHaveBeenCalled();
  await f.run("plan change-a");
  expect(f.plan).toHaveBeenCalledExactlyOnceWith("change-a", f.ctx, false);
  expect(f.selectChange.mock.calls).toEqual([
    [f.ctx, true],
    [f.ctx, true],
  ]);
});

it.each([
  "explore",
  "explore  \n  ",
  "plan ../../other",
  "plan change-a extra",
  "plan --agent --agent change-a",
  "plan --direct change-a",
  "plan --agent ../other",
  "implement --agent --direct change-a",
  "implement --unknown",
  "implement --direct a b",
  "resume ../other",
  "cancel change-a extra",
  "rollback change-a",
  "approve change-a --approve",
  "accept 1.1 --pass",
  "exit change-a",
])("refuses %s without calling any action", async (input) => {
  const f = fixture();
  await f.run(input);
  for (const action of [
    f.explore,
    f.selectChange,
    f.planNew,
    f.plan,
    f.implement,
    f.status,
    f.resume,
    f.cancel,
  ])
    expect(action).not.toHaveBeenCalled();
  expect(f.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ content: expect.stringContaining("refused") }),
    { triggerTurn: false },
  );
});

it.each([
  "../other",
  "/tmp/outside",
  "a\\b",
  "a/b",
  "%2e%2e",
  "a\0b",
  "A",
  "a".repeat(129),
])(
  "rejects a single unsafe cancel ID before invoking native cleanup: %j",
  async (id) => {
    const f = fixture();
    await f.run(`cancel ${id}`);
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          "Change id must be a 1–128 character lowercase kebab identifier",
        ),
      }),
      { triggerTurn: false },
    );
  },
);

it("routes bare and named status without a session message; resume is never inferred", async () => {
  const f = fixture();
  await f.run("");
  expect(f.status).toHaveBeenLastCalledWith(f.ctx, undefined);
  expect(f.notify).toHaveBeenLastCalledWith(
    "Read only status\n\nUsage: /opsx:flow <explore | plan | implement | status | resume | cancel> [arguments]",
    "info",
  );
  await f.run("status change-a");
  expect(f.status).toHaveBeenLastCalledWith(f.ctx, "change-a");
  expect(f.notify).toHaveBeenLastCalledWith("Read only status", "info");
  expect(f.sendMessage).not.toHaveBeenCalled();
  expect(f.resume).not.toHaveBeenCalled();
  await f.run("resume change-a");
  expect(f.resume).toHaveBeenLastCalledWith(f.ctx, "change-a");
  await f.run("cancel");
  expect(f.cancel).toHaveBeenLastCalledWith(f.ctx, undefined);
  expect(f.selectChange).not.toHaveBeenCalled();
});

it("registered completion has no command, notification or model side effects", async () => {
  const f = fixture();
  const complete = f.commands.get("opsx:flow")?.getArgumentCompletions;
  expect(await complete?.("imp")).toEqual([
    { value: "implement", label: "implement" },
  ]);
  expect(await complete?.("implement ")).toBeNull();
  const readDir = vi.spyOn(fs, "readdirSync");
  expect(await complete?.("implement --")).toHaveLength(2);
  expect(readDir).not.toHaveBeenCalled();
  readDir.mockRestore();
  for (const effect of [
    f.explore,
    f.planNew,
    f.selectChange,
    f.isActivePlan,
    f.cancel,
    f.plan,
    f.implement,
    f.status,
    f.resume,
    f.notify,
    f.sendMessage,
  ])
    expect(effect).not.toHaveBeenCalled();
});

it("applies mode completion through the Pi provider without losing surrounding text", async () => {
  const f = fixture();
  const command = f.commands.get("opsx:flow")!;
  const provider = new CombinedAutocompleteProvider(
    [
      {
        name: "opsx:flow",
        getArgumentCompletions: command.getArgumentCompletions,
      },
    ],
    f.ctx.cwd,
  );
  for (const [line, cursor, label, expected] of [
    [
      "/opsx:flow implement change-a --",
      "/opsx:flow implement change-a --".length,
      "--direct",
      "/opsx:flow implement change-a --direct",
    ],
    [
      "/opsx:flow plan --a change-a",
      "/opsx:flow plan --a".length,
      "--agent",
      "/opsx:flow plan --agent change-a",
    ],
  ] as const) {
    const result = await provider.getSuggestions([line], 0, cursor, {
      signal: new AbortController().signal,
    });
    const item = result!.items.find((candidate) => candidate.label === label)!;
    expect(item.description).toBeTruthy();
    expect(
      provider.applyCompletion([line], 0, cursor, item, result!.prefix).lines,
    ).toEqual([expected]);
  }
  expect(f.sendMessage).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
  expect(f.implement).not.toHaveBeenCalled();
});

it("shows status for the active plan without starting it", async () => {
  const f = fixture();
  f.isActivePlan.mockImplementation((_ctx, id) => id === "change-a");
  await f.run("plan change-a");
  expect(f.status).toHaveBeenCalledWith(f.ctx, "change-a");
  expect(f.notify).toHaveBeenCalledWith("Read only status", "info");
  expect(f.plan).not.toHaveBeenCalled();
  expect(f.sendMessage).not.toHaveBeenCalled();

  await f.run("plan change-b");
  expect(f.plan).toHaveBeenCalledOnce();
  expect(f.plan).toHaveBeenCalledWith("change-b", f.ctx, false);
});

it.each([false, true])(
  "routes explicit agent planning with or without an active plan (%s)",
  async (active) => {
    const f = fixture();
    f.isActivePlan.mockReturnValue(active);
    await f.run("plan --agent change-a");
    expect(f.plan).toHaveBeenCalledExactlyOnceWith("change-a", f.ctx, true);
    expect(f.implement).not.toHaveBeenCalled();
    expect(f.status).not.toHaveBeenCalled();
  },
);

it("reuses the implicit target for planning status, agent planning and both implementation modes", async () => {
  const f = fixture();
  const assertCurrent = vi.fn();
  f.selectChange.mockResolvedValue({
    kind: "existing",
    changeId: "change-a",
    assertCurrent,
  });
  f.isActivePlan.mockReturnValue(true);
  await f.run("plan");
  expect(f.status).toHaveBeenCalledWith(f.ctx, "change-a");
  expect(f.plan).not.toHaveBeenCalled();
  await f.run("plan --agent");
  expect(f.plan).toHaveBeenCalledExactlyOnceWith("change-a", f.ctx, true);
  for (const suffix of [" --direct", " --agent", ""]) {
    await f.run(`implement${suffix}`);
    expect(f.implement).toHaveBeenLastCalledWith(
      `${suffix.trimStart()} change-a`.trim(),
      f.ctx,
    );
  }
  expect(assertCurrent).toHaveBeenCalledTimes(5);
  expect(f.selectChange.mock.calls.map(([, allowNew]) => allowNew)).toEqual([
    true,
    true,
    false,
    false,
    false,
  ]);
  expect(f.planNew).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledWith("OpenSpec implement: change-a", "info");
});

it("rejects unnamed agent planning before any selection when busy", async () => {
  const f = fixture();
  f.isIdle.mockReturnValue(false);
  await f.run("plan --agent");
  expect(f.notify).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("Pi is busy"),
    "error",
  );
  expect(f.selectChange).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
  expect(f.sendMessage).not.toHaveBeenCalled();
});

it("does not dispatch an implicit selection that is no longer current", async () => {
  const f = fixture();
  f.selectChange.mockResolvedValue({
    kind: "existing",
    changeId: "change-a",
    assertCurrent() {
      throw new Error("stale selection");
    },
  });
  await f.run("implement --direct");
  expect(f.implement).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledWith(
    expect.stringContaining("stale selection"),
    "error",
  );
  expect(f.sendMessage).not.toHaveBeenCalled();
});

it("reports headless agent-planning refusals without querying or starting on busy", async () => {
  const f = fixture();
  Object.assign(f.ctx, { hasUI: false });
  f.isIdle.mockReturnValue(false);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await f.run("plan --agent");
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Pi is busy"),
    );
  } finally {
    stderr.mockRestore();
  }
  expect(f.selectChange).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
  expect(f.sendMessage).not.toHaveBeenCalled();
});

it("displays an existing planner's status in headless mode without starting again", async () => {
  const f = fixture();
  Object.assign(f.ctx, { hasUI: false });
  f.selectChange.mockResolvedValue({
    kind: "existing",
    changeId: "change-a",
    assertCurrent() {},
  });
  f.isActivePlan.mockReturnValue(true);
  f.status.mockResolvedValue(
    "OpenSpec change-a: planning; independent review OKAY.",
  );
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await f.run("plan");
    expect(stderr).toHaveBeenLastCalledWith(
      "OpenSpec change-a: planning; independent review OKAY.\n",
    );
  } finally {
    stderr.mockRestore();
  }
  expect(f.plan).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
  expect(f.status).toHaveBeenCalledExactlyOnceWith(f.ctx, "change-a");
  expect(f.sendMessage).not.toHaveBeenCalled();
});

it("does not start named agent creation while busy or headless", async () => {
  const f = fixture();
  f.isIdle.mockReturnValueOnce(false);
  await f.run("plan --agent missing");
  expect(f.plan).not.toHaveBeenCalled();
  Object.assign(f.ctx, { hasUI: false });
  await f.run("plan --agent missing");
  expect(f.planNew).not.toHaveBeenCalled();
  expect(f.plan).toHaveBeenCalledExactlyOnceWith("missing", f.ctx, true);
});

it("keeps agent planning out of ordinary replan admission", async () => {
  const f = fixture();
  f.replan.mockResolvedValue(true);
  f.selectChange
    .mockResolvedValueOnce({ kind: "new", assertCurrent() {} })
    .mockResolvedValueOnce({
      kind: "existing",
      changeId: "change-a",
      assertCurrent() {},
    });
  await f.run("plan --agent");
  await f.run("plan --agent missing");
  await f.run("plan --agent");
  await f.run("plan --agent change-b");
  expect(f.replan).not.toHaveBeenCalled();
  expect(f.planNew.mock.calls).toEqual([
    [f.ctx, undefined, true],
    [f.ctx, "missing", true],
  ]);
  expect(f.plan.mock.calls).toEqual([
    ["change-a", f.ctx, true],
    ["change-b", f.ctx, true],
  ]);
  await f.run("plan change-b");
  expect(f.replan).toHaveBeenCalledExactlyOnceWith("change-b", f.ctx);
  expect(f.plan).toHaveBeenCalledTimes(2);
  expect(f.implement).not.toHaveBeenCalled();
});

it("routes literal suffixes without interpreting flags or restarting active plans", async () => {
  const f = fixture();
  const text = '"A  B"\n--agent -- x--y';
  for (const prefix of ["change-a --agent", "--agent change-a", "change-a"]) {
    await f.run(`plan ${prefix}\t--   ${text}  `);
    expect(f.plan).toHaveBeenLastCalledWith(
      "change-a",
      f.ctx,
      prefix.includes("--agent"),
      text,
    );
  }
  expect(f.replan).toHaveBeenCalledWith("change-a", f.ctx, text);
  await f.run("plan change-b -- x--y");
  expect(f.plan).toHaveBeenLastCalledWith("change-b", f.ctx, false, "x--y");
  await f.run("plan missing -- note");
  expect(f.planNew).toHaveBeenCalledWith(f.ctx, "missing", false, "note");
  f.isActivePlan.mockReturnValue(true);
  await f.run("plan change-a -- ignored");
  expect(f.plan).toHaveBeenCalledTimes(4);
  await f.run("explore topic -- literal");
  expect(f.explore).toHaveBeenCalledWith("topic -- literal", f.ctx);
});
it.each([
  "plan --",
  "plan change-a -- \n ",
  "plan a b -- x",
  "plan --agent --agent -- x",
  "plan --message x",
  "plan change-a-- note",
  "implement change-a -- x",
])("rejects %s before routing", async (args) => {
  const f = fixture();
  await f.run(args);
  for (const fn of [f.plan, f.planNew, f.selectChange, f.replan, f.implement])
    expect(fn).not.toHaveBeenCalled();
  expect(f.sendMessage).toHaveBeenCalledOnce();
});

it("dispatches explicit transitions during discussion and rechecks the picker", async () => {
  const f = fixture();
  await f.run("explore compare");
  f.isIdle.mockReturnValue(false);
  await f.run("plan --agent change-a");
  expect(f.planNew).not.toHaveBeenCalled();
  await f.run("implement --direct change-a");
  expect(f.implement).toHaveBeenCalledOnce();
  await f.run("resume change-a");
  await f.run("cancel change-a");
  expect(f.resume).toHaveBeenCalledOnce();
  expect(f.cancel).toHaveBeenCalledOnce();
  f.isIdle.mockReturnValue(true);
  f.selectChange.mockResolvedValue({
    kind: "existing",
    changeId: "change-a",
    assertCurrent() {
      throw new Error("stale selection");
    },
  });
  await f.run("plan");
  expect(f.plan).not.toHaveBeenCalled();
});
