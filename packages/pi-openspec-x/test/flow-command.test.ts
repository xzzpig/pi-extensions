import { expect, it, vi } from "vitest";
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
  const isActivePlan = vi.fn(
    (_ctx: ExtensionCommandContext, _changeId: string) => false,
  );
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
      exploring: () => exploring,
      planNew,
      plan,
      implement,
      status,
      resume,
      cancel,
      isActivePlan,
    },
  );
  const notify = vi.fn();
  const ctx = { ui: { notify } } as unknown as ExtensionCommandContext;
  return {
    commands,
    sendMessage,
    isActivePlan,
    explore,
    planNew,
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

it("does not turn active exploration into planning or implementation", async () => {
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

it("distinguishes exploration, bare plan and named plan without choosing an existing change", async () => {
  const f = fixture();
  await f.run("explore  a  b\nsecond line  ");
  expect(f.explore).toHaveBeenCalledExactlyOnceWith(
    " a  b\nsecond line  ",
    f.ctx,
  );
  await f.run("plan  ");
  expect(f.planNew).toHaveBeenCalledExactlyOnceWith(f.ctx);
  expect(f.plan).not.toHaveBeenCalled();
  await f.run("plan change-a");
  expect(f.plan).toHaveBeenCalledExactlyOnceWith("change-a", f.ctx, false);
});

it.each([
  "explore",
  "explore  \n  ",
  "plan ../../other",
  "plan change-a extra",
  "plan --agent",
  "plan --agent --agent change-a",
  "plan --direct change-a",
  "plan --agent ../other",
  "implement --agent --direct change-a",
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
});

it("registered completion has no command, notification or model side effects", async () => {
  const f = fixture();
  const complete = f.commands.get("opsx:flow")?.getArgumentCompletions;
  expect(await complete?.("imp")).toEqual([
    { value: "implement", label: "implement" },
  ]);
  expect(await complete?.("implement ")).toBeNull();
  for (const effect of [
    f.plan,
    f.implement,
    f.status,
    f.resume,
    f.notify,
    f.sendMessage,
  ])
    expect(effect).not.toHaveBeenCalled();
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
