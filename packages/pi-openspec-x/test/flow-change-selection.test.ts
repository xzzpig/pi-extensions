import * as fs from "node:fs";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { registerFlowChangeSelection } from "../src/flow-change-selection.ts";
import { registerFlowCommand } from "../src/flow-command.ts";
import { prepareImplementation } from "../src/implementation-admission.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import { projectRecords } from "../src/project-records.ts";
import type { createCurrentChangeReader } from "../src/project-flow-status.ts";
import { makeTempDir } from "./helpers.ts";

let cwd: string;
let changes: string;
function add(id: string) {
  const directory = path.join(changes, id);
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}
beforeEach(() => {
  cwd = fs.realpathSync(makeTempDir("opsx-change-selection-"));
  changes = path.join(cwd, "openspec", "changes");
  add("change-a");
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

function fixture(hasUI = true) {
  const query =
    vi.fn<NonNullable<Parameters<typeof registerFlowChangeSelection>[2]>>();
  query.mockResolvedValue({
    root: { path: cwd },
    changes: [{ name: "change-a" }],
  });
  const current =
    vi.fn<Awaited<ReturnType<ReturnType<typeof createCurrentChangeReader>>>>();
  current.mockReturnValue({ kind: "none", focus: null });
  const beforeDispatch = vi.fn<() => void | Promise<void>>();
  const select = vi.fn<ExtensionCommandContext["ui"]["select"]>();
  const notify = vi.fn();
  const ctx = {
    cwd,
    hasUI,
    sessionManager: {
      getSessionId: () => "session",
      getSessionFile: () => "session.jsonl",
      getLeafId: () => "leaf",
      getBranch: () => [{ id: "leaf" }],
    },
    isIdle: () => true,
    ui: { select, notify },
  } as unknown as ExtensionCommandContext;
  const on = vi.fn();
  const choose = registerFlowChangeSelection(
    { on },
    async () => current,
    query,
  );
  const plan = vi.fn(),
    planNew = vi.fn(),
    implement = vi.fn(),
    notice = vi.fn();
  const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
  registerFlowCommand(
    { registerCommand, sendMessage: notice },
    {
      plan,
      planNew,
      implement,
      async selectChange(ctx, allowNew) {
        const selection = await choose(ctx, allowNew);
        await beforeDispatch();
        return selection;
      },
    },
  );
  return {
    current,
    beforeDispatch,
    notify,
    select,
    query,
    ctx,
    choose,
    on,
    plan,
    planNew,
    implement,
    notice,
    run: (args: string) => registerCommand.mock.calls[0]![1].handler(args, ctx),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const active = {
  kind: "activity",
  changeId: "change-a",
  token: "owner",
} as const;
const noFocus = { kind: "none", focus: null } as const;

test("current change works headlessly without CLI or change dialog; stale targets do not fall back", async () => {
  const f = fixture(false);
  f.current.mockReturnValue(active);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await f.run("implement --direct");
    expect(f.implement).toHaveBeenCalledExactlyOnceWith(
      "--direct change-a",
      f.ctx,
    );
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      "OpenSpec implement: change-a\n",
    );
    fs.renameSync(path.join(changes, "change-a"), add("archive") + "/change-a");
    await f.run("plan");
    expect(stderr).toHaveBeenLastCalledWith(
      expect.stringContaining("no longer available"),
    );
  } finally {
    stderr.mockRestore();
  }
  expect(f.notice).not.toHaveBeenCalled();
  expect(f.query).not.toHaveBeenCalled();
  expect(f.select).not.toHaveBeenCalled();
  expect(f.planNew).not.toHaveBeenCalled();
});

test("picker sorts and deduplicates active IDs including unplanned skeletons; excludes invalid, unsafe, archived and nested entries", async () => {
  add("change-z");
  add("archive/old");
  add("nested-marker/mobile");
  add("nested-warning/ios");
  add("flagged");
  fs.symlinkSync(path.join(changes, "change-z"), path.join(changes, "symlink"));
  const f = fixture();
  f.query.mockResolvedValue({
    root: { path: cwd },
    changes: [
      ...[
        "change-z",
        "../not-a-change",
        "change-a",
        "change-z",
        "archive",
        "symlink",
        "missing",
        "nested-warning",
      ].map((name) => ({ name })),
      { name: "nested-marker", nested: ["nested-marker/mobile"] },
      { name: "flagged", archived: true },
    ],
    warnings: [{ code: "nested_change_directory", name: "nested-warning" }],
  });
  f.select.mockResolvedValue("change-a");
  await f.run("plan --agent");
  expect(f.query).toHaveBeenCalledWith(
    ["list", "--json"],
    expect.objectContaining({ cwd }),
  );
  expect(f.select).toHaveBeenCalledWith("Select an OpenSpec change", [
    "Cancel",
    "Create a new change",
    "change-a",
    "change-z",
  ]);
  expect(f.plan).toHaveBeenCalledExactlyOnceWith("change-a", f.ctx, true);
});

test("a single entry still asks; escape or Cancel does not dispatch", async () => {
  const f = fixture();
  f.select
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce("Cancel")
    .mockResolvedValueOnce("change-a");
  await f.run("implement");
  await f.run("implement");
  expect(f.implement).not.toHaveBeenCalled();
  expect(f.select).toHaveBeenCalledWith("Select an OpenSpec change", [
    "Cancel",
    "change-a",
  ]);
  await f.run("implement");
  expect(f.implement).toHaveBeenCalledExactlyOnceWith("change-a", f.ctx);
});

test("an empty project offers explicit new for both planning modes; no UI requires an ID", async () => {
  const f = fixture();
  f.query.mockResolvedValue({ root: { path: cwd }, changes: [] });
  f.select.mockResolvedValue("Create a new change");
  await f.run("implement");
  expect(f.select).not.toHaveBeenCalled();
  expect(f.implement).not.toHaveBeenCalled();
  await f.run("plan");
  expect(f.select).toHaveBeenCalledWith("Select an OpenSpec change", [
    "Cancel",
    "Create a new change",
  ]);
  expect(f.planNew).toHaveBeenCalledExactlyOnceWith(f.ctx);
  const headless = fixture(false);
  await expect(headless.choose(headless.ctx, true)).rejects.toThrow(
    "explicit change ID",
  );
  expect(headless.query).not.toHaveBeenCalled();
  expect(headless.select).not.toHaveBeenCalled();
});

test.each(["Goal-X focus is unknown", "Cannot read .pi/opsx binding"])(
  "uncertain association does not invoke CLI, UI or creation: %s",
  async (message) => {
    const f = fixture();
    f.current.mockImplementation(() => {
      throw new Error(message);
    });
    await f.run("plan");
    expect(f.query).not.toHaveBeenCalled();
    expect(f.select).not.toHaveBeenCalled();
    expect(f.planNew).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenCalledWith(
      expect.stringContaining(message),
      "error",
    );
    expect(f.notice).not.toHaveBeenCalled();
  },
);

test("query project mismatch, malformed list and CLI failure do not open a picker", async () => {
  const f = fixture();
  f.query
    .mockResolvedValueOnce({ root: { path: "/another-project" }, changes: [] })
    .mockResolvedValueOnce({ root: null, changes: [] })
    .mockResolvedValueOnce({ root: { path: cwd } })
    .mockResolvedValueOnce({ root: { path: cwd }, changes: [{ bad: "field" }] })
    .mockRejectedValueOnce(new Error("CLI timeout"));
  for (const cause of [
    "planning root",
    "No OpenSpec root found",
    "expected a project root path and a change list",
    "invalid change-list entry",
    "CLI timeout",
  ]) {
    await expect(f.choose(f.ctx, true)).rejects.toThrow(
      new RegExp(`${cause}.*Retry the command or pass an explicit change ID`),
    );
  }
  expect(f.select).not.toHaveBeenCalled();
});

test("tree navigation cancels the outstanding query and ignores its late reply", async () => {
  const f = fixture();
  const listed = deferred<unknown>();
  f.query.mockReturnValue(listed.promise);
  const pending = f.choose(f.ctx, true);
  await vi.waitFor(() => expect(f.query).toHaveBeenCalled());
  const signal = f.query.mock.calls[0]?.[1]?.scope?.signal;
  f.on.mock.calls.find(([event]) => event === "session_tree")![1]();
  expect(signal?.aborted).toBe(true);
  listed.resolve({ root: { path: cwd }, changes: [] });
  await expect(pending).rejects.toThrow("stale");
  expect(f.select).not.toHaveBeenCalled();
});

test.each([
  "focus",
  "activity",
  "directory",
  "archive",
  "session",
  "project",
  "no-focus-again",
])("rechecks a picker that was open during %s", async (change) => {
  const f = fixture();
  const picked = deferred<string>();
  f.select.mockReturnValue(picked.promise);
  const run = f.run("plan");
  await vi.waitFor(() => expect(f.select).toHaveBeenCalled());
  const focused = {
    kind: "none",
    focus: {
      goalId: "unbound",
      status: "paused",
      goalRevision: "rev",
      focusRevision: 1,
      sessionId: "session",
    },
  } as const;
  const directory = path.join(changes, "change-a");
  if (change === "focus") f.current.mockReturnValue(focused);
  if (change === "activity") f.current.mockReturnValue(active);
  if (change === "session")
    f.on.mock.calls.find(([event]) => event === "session_shutdown")![1]();
  if (change === "project") Object.assign(f.ctx, { cwd: changes });
  if (change === "directory" || change === "archive") {
    fs.renameSync(directory, path.join(add("archive"), "change-a"));
    if (change === "directory") add("change-a");
  }
  if (change === "no-focus-again") {
    f.current.mockReturnValue(focused);
    f.current.mockReturnValue(noFocus);
  }
  picked.resolve("change-a");
  await run;
  if (change === "no-focus-again") {
    expect(f.plan).toHaveBeenCalledExactlyOnceWith("change-a", f.ctx, false);
  } else {
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.planNew).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenCalledWith(
      expect.stringContaining("refused"),
      "error",
    );
    expect(f.notice).not.toHaveBeenCalled();
  }
});

test.each([false, true])(
  "after dispatch the existing mode-picker review check owns admission (edited: %s)",
  async (edited) => {
    const directory = add("change-a");
    fs.mkdirSync(path.join(directory, "specs"));
    for (const file of [
      "proposal.md",
      "requirements.md",
      "design.md",
      "tasks.md",
      "specs/demo.md",
    ])
      fs.writeFileSync(
        path.join(directory, file),
        file === "tasks.md" ? "- [ ] 1.1 Demo\n" : "Requirement\n",
      );
    projectRecords(cwd).writeReview({
      changeId: "change-a",
      verdict: "OKAY",
      revisionHash: readPlanRevision(cwd, "change-a").revisionHash,
      source: {
        requestId: "request",
        ownerRunId: "owner",
        nodeId: "node",
        runId: "run",
      },
    });
    const f = fixture();
    f.select
      .mockResolvedValueOnce("change-a")
      .mockImplementationOnce(async (_title, modes) => {
        fs.renameSync(directory, path.join(changes, "original"));
        fs.cpSync(path.join(changes, "original"), directory, {
          recursive: true,
        });
        if (edited)
          fs.appendFileSync(
            path.join(directory, "design.md"),
            "Changed during mode selection\n",
          );
        return modes[1];
      });
    const admitted = vi.fn();
    f.implement.mockImplementation(
      async (args: string, ctx: ExtensionCommandContext) => {
        const request = await prepareImplementation(args, ctx);
        admitted(request?.mode);
      },
    );
    await f.run("implement");
    if (edited) {
      expect(admitted).not.toHaveBeenCalled();
      expect(f.notice).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("no confirmed independent OKAY"),
        }),
        { triggerTurn: false },
      );
    } else expect(admitted).toHaveBeenCalledExactlyOnceWith("direct");
  },
);

test("a same-ID OPSX binding update rejects the old target even when native focus is unchanged", async () => {
  const f = fixture();
  const goalId = "existing-goal";
  const records = projectRecords(cwd);
  const focus = {
    goalId,
    status: "paused",
    focusRevision: 2,
    goalRevision: "unchanged",
    sessionId: "session",
  } as const;
  records.bindGoal({
    goalId,
    changeId: "change-a",
    mode: "direct",
    revisionHash: "a".repeat(64),
  });
  f.current.mockImplementation(() => ({
    kind: "binding",
    changeId: "change-a",
    focus,
    binding: records.readBinding(goalId)!,
  }));
  f.beforeDispatch.mockImplementationOnce(() => {
    records.beginReplan(records.readBinding(goalId)!, focus.sessionId);
  });
  await f.run("implement --direct");
  expect(f.beforeDispatch).toHaveBeenCalledOnce();
  expect(f.implement).not.toHaveBeenCalled();
  expect(f.query).not.toHaveBeenCalled();
  expect(f.select).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledWith(
    expect.stringContaining("selection is stale; retry"),
    "error",
  );
  expect(f.notice).not.toHaveBeenCalled();
});

test.each([undefined, "Cannot confirm Goal-X focus"])(
  "unnamed headless agent plan reports why it cannot pick a change: %s",
  async (error) => {
    const f = fixture(false);
    if (error)
      f.current.mockImplementation(() => {
        throw new Error(`${error}. Use an explicit change ID.`);
      });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await f.run("plan --agent");
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/explicit change ID/i),
      );
    } finally {
      stderr.mockRestore();
    }
    expect(f.notice).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
    expect(f.select).not.toHaveBeenCalled();
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.planNew).not.toHaveBeenCalled();
  },
);

test.each(["change-a", "Create a new change"])(
  "refuses %s if the project root disappears while picking",
  async (choice) => {
    const f = fixture();
    const picked = deferred<string>();
    f.select.mockReturnValue(picked.promise);
    const run = f.run("plan");
    await vi.waitFor(() => expect(f.select).toHaveBeenCalled());
    const moved = `${cwd}-moved`;
    fs.renameSync(cwd, moved);
    try {
      picked.resolve(choice);
      await run;
      expect(f.notify).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/retry the command.*ENOENT/i),
        "error",
      );
      expect(f.notice).not.toHaveBeenCalled();
      expect(f.plan).not.toHaveBeenCalled();
      expect(f.planNew).not.toHaveBeenCalled();
    } finally {
      fs.renameSync(moved, cwd);
    }
  },
);

test.each(["cli", "picker"])(
  "rejects a replacement project at the same path during %s",
  async (stage) => {
    const f = fixture();
    const listed = deferred<unknown>();
    const picked = deferred<string>();
    if (stage === "cli") f.query.mockReturnValue(listed.promise);
    else f.select.mockReturnValue(picked.promise);
    const run = f.run("plan");
    await vi.waitFor(() =>
      expect(stage === "cli" ? f.query : f.select).toHaveBeenCalled(),
    );
    const moved = `${cwd}-original`;
    fs.renameSync(cwd, moved);
    try {
      add("change-a");
      if (stage === "cli")
        listed.resolve({
          root: { path: cwd },
          changes: [{ name: "change-a" }],
        });
      else picked.resolve("Create a new change");
      await run;
      expect(f.select).toHaveBeenCalledTimes(stage === "cli" ? 0 : 1);
      expect(f.notify).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/selection is stale; retry/i),
        "error",
      );
      expect(f.notice).not.toHaveBeenCalled();
      expect(f.plan).not.toHaveBeenCalled();
      expect(f.planNew).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.renameSync(moved, cwd);
    }
  },
);

test.each(["activity", "focus"])(
  "blocks new after %s appears between selection and handoff",
  async (which) => {
    const f = fixture();
    f.select.mockResolvedValue("Create a new change");
    f.beforeDispatch.mockImplementationOnce(() => {
      if (which === "activity") f.current.mockReturnValue(active);
      else
        f.current.mockReturnValue({
          kind: "none",
          focus: {
            status: "active",
            goalId: "goal",
            focusRevision: 1,
            goalRevision: "rev",
            sessionId: "session",
          },
        });
    });
    await f.run("plan");
    expect(f.beforeDispatch).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledWith(
      expect.stringContaining("stale"),
      "error",
    );
    expect(f.notice).not.toHaveBeenCalled();
    expect(f.planNew).not.toHaveBeenCalled();
  },
);

test("late CLI rejection after navigating the tree reports only in UI, not the new branch", async () => {
  const f = fixture();
  const listed = deferred<unknown>();
  f.query.mockReturnValue(listed.promise);
  const run = f.run("implement");
  await vi.waitFor(() => expect(f.query).toHaveBeenCalled());
  const messages = {
    newBranch: [] as unknown[],
    modelContext: [] as unknown[],
  };
  f.notice.mockImplementation((message) => {
    messages.newBranch.push(message);
    messages.modelContext.push(message);
  });
  Object.assign(f.ctx.sessionManager, { getLeafId: () => "new-branch" });
  f.on.mock.calls.find(([event]) => event === "session_tree")![1]();
  // A late response is ignored even if the process did not observe cancellation.
  listed.resolve({ root: { path: cwd }, changes: [{ name: "change-a" }] });
  await run;
  expect(f.notify).toHaveBeenCalledWith(
    expect.stringContaining("selection is stale"),
    "error",
  );
  expect(f.notice).not.toHaveBeenCalled();
  expect(messages).toEqual({ newBranch: [], modelContext: [] });
  expect(f.select).not.toHaveBeenCalled();
  expect(f.implement).not.toHaveBeenCalled();
});

test("agent creation requires explicit selection even without candidates", async () => {
  const f = fixture();
  f.query.mockResolvedValue({ root: { path: cwd }, changes: [] });
  f.select
    .mockResolvedValueOnce("Cancel")
    .mockResolvedValueOnce("Create a new change");
  await f.run("plan --agent");
  expect(f.select).toHaveBeenCalledWith("Select an OpenSpec change", [
    "Cancel",
    "Create a new change",
  ]);
  expect(f.planNew).not.toHaveBeenCalled();
  await f.run("plan --agent");
  expect(f.planNew).toHaveBeenCalledExactlyOnceWith(f.ctx, undefined, true);
  expect(f.plan).not.toHaveBeenCalled();
  expect(f.implement).not.toHaveBeenCalled();
});

test("supplement follows only the selected or associated request", async () => {
  const f = fixture();
  f.select
    .mockResolvedValueOnce("Cancel")
    .mockResolvedValueOnce("change-a")
    .mockResolvedValueOnce("Create a new change");
  await f.run("plan -- cancelled");
  await f.run("plan -- selected");
  await f.run("plan --agent -- new");
  expect(f.plan).toHaveBeenCalledExactlyOnceWith(
    "change-a",
    f.ctx,
    false,
    "selected",
  );
  expect(f.planNew).toHaveBeenCalledExactlyOnceWith(
    f.ctx,
    undefined,
    true,
    "new",
  );
  f.current.mockReturnValue(active);
  await f.run("plan -- current");
  expect(f.plan).toHaveBeenLastCalledWith("change-a", f.ctx, false, "current");
});
