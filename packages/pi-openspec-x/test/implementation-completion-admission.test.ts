import fs, { realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { registerImplementationEntry } from "../src/implementation-entry.ts";
import type { registerPlanEntry } from "../src/plan-entry.ts";
import { projectRecords } from "../src/project-records.ts";
import { registerProjectFlowCancel } from "../src/project-flow-cancel.ts";

const { unavailable } = vi.hoisted(() => ({
  unavailable: vi.fn<() => Promise<unknown>>(async () => {
    throw new Error("Fixture peer has no compatible workflow control.");
  }),
}));
vi.mock("../src/dependencies.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/dependencies.ts")>()),
  loadGoalWorkflowControlFacet: unavailable,
}));

test("a missing workflow peer must not treat an unknown shared-pool target as unbound", async () => {
  const cwd = realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "opsx-legacy-completion-")),
  );
  try {
    // Capture the production tool_call hook, with an actually unsupported peer.
    let hook:
      | ((
          event: { toolName: string; input: object },
          ctx: ExtensionContext,
        ) => unknown)
      | undefined;
    const pi = {
      on(name: string, handler: typeof hook) {
        if (name === "tool_call") hook = handler;
      },
      events: { on() {} },
    } as unknown as ExtensionAPI;
    registerImplementationEntry(pi, {} as ReturnType<typeof registerPlanEntry>);
    const complete = (focusedGoalId?: string | null) =>
      hook?.({ toolName: "update_goal", input: { status: "complete" } }, {
        cwd,
        sessionManager: {
          getSessionId: () => "isolated-legacy-session",
          getLeafId: () => "leaf",
          getBranch: () =>
            focusedGoalId === undefined
              ? []
              : [
                  {
                    type: "custom",
                    customType: "pi-goal-focus",
                    data: { version: 1, focusedGoalId },
                  },
                ],
        },
      } as unknown as ExtensionContext);
    expect(await complete(null)).toBeUndefined();
    projectRecords(cwd).bindGoal({
      goalId: "bound",
      changeId: "change-a",
      mode: "direct",
      revisionHash: "a".repeat(64),
    });
    expect(await complete("unclassified")).toMatchObject({ block: true });
    expect(await complete("bound")).toMatchObject({ block: true });
    expect(await complete()).toMatchObject({ block: true });
    expect(unavailable).toHaveBeenCalledTimes(4);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("unreadable project binding storage reports the error and refuses native operations", async () => {
  const cwd = realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "opsx-binding-permission-")),
  );
  type Hook = (event: object, ctx: ExtensionContext) => unknown;
  const hooks = new Map<string, Hook>();
  const listeners = new Map<string, (event: object) => void>();
  const ui = { notify: vi.fn(), select: vi.fn() };
  const prepareClear = vi.fn();
  const ctx = {
    cwd,
    ui,
    sessionManager: {
      getSessionId: () => "session",
      getLeafId: () => "leaf",
      getBranch: () => [],
    },
  } as unknown as ExtensionContext;
  const pi = {
    on(name: string, handler: Hook) {
      hooks.set(name, handler);
    },
    events: {
      on(name: string, handler: (event: object) => void) {
        listeners.set(name, handler);
      },
    },
  } as unknown as ExtensionAPI;
  registerImplementationEntry(pi, {} as ReturnType<typeof registerPlanEntry>);
  const start = hooks.get("session_start")!;
  await start({}, ctx);
  registerProjectFlowCancel(pi, prepareClear);
  const records = projectRecords(cwd);
  records.bindGoal({
    goalId: "bound",
    changeId: "change-a",
    mode: "direct",
    revisionHash: "b".repeat(64),
  });
  const open = fs.openSync;
  const directory = path.join(cwd, ".pi");
  const spy = vi
    .spyOn(fs, "openSync")
    .mockImplementation((file, flags, mode) => {
      if (
        typeof file === "string" &&
        file.endsWith("/opsx") &&
        realpathSync(path.dirname(file)) === directory
      )
        throw Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        });
      return open(file, flags, mode);
    });
  syncBuiltinESMExports();
  try {
    const diagnostic =
      /Cannot read OpenSpec bindings at .*\.pi\/opsx\/bindings: EACCES.*Fix the project storage and retry/;
    const operation = {
      toolName: "update_goal",
      input: { status: "complete" },
    };
    await expect(hooks.get("tool_call")?.(operation, ctx)).resolves.toEqual({
      block: true,
      reason: expect.stringMatching(diagnostic),
    });
    for (const goalId of ["bound", "ordinary"]) {
      const common = { version: 1, sessionId: "session", goalId, cwd, ctx };
      const defer = vi.fn();
      listeners.get("pi-goal:before-auto-continue:v1")?.({ ...common, defer });
      expect(defer).toHaveBeenCalledWith({
        owner: "pi-openspec-x",
        reason: expect.stringMatching(diagnostic),
      });
      expect(ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(diagnostic),
        "error",
      );
      const resume = vi.fn<(run: () => Promise<object>) => void>();
      listeners.get("pi-goal:before-workflow-resume:v1")?.({
        ...common,
        prepare: resume,
      });
      expect(resume).toHaveBeenCalledOnce();
      await expect(resume.mock.calls[0]![0]()).resolves.toEqual({
        ok: false,
        reason: expect.stringMatching(diagnostic),
      });
      ui.notify.mockClear();
      const clear = vi.fn<(run: () => Promise<boolean>) => void>();
      listeners.get("pi-goal:before-native-workflow-clear:v1")?.({
        ...common,
        prepare: clear,
      });
      expect(ui.notify).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(diagnostic),
        "error",
      );
      expect(clear).toHaveBeenCalledOnce();
      await expect(clear.mock.calls[0]![0]()).resolves.toBe(false);
    }
    expect(prepareClear).not.toHaveBeenCalled();
    expect(ui.select).not.toHaveBeenCalled();

    spy.mockRestore();
    syncBuiltinESMExports();
    const ordinary = {
      version: 1,
      sessionId: "session",
      goalId: "ordinary",
      cwd,
      ctx,
    };
    const identity = {
      sessionId: "session",
      goalId: "ordinary",
      goalRevision: "a".repeat(64),
      focusRevision: 1,
      status: "paused",
    };
    unavailable.mockResolvedValue({
      getGoalWorkflowControl: () => ({
        version: 1,
        getIdentity: () => identity,
        getSnapshot: () => ({
          version: 1,
          identity,
          turnBuffered: false,
          objective: "Ordinary native goal",
        }),
        request: vi.fn(),
      }),
    });
    await start({}, ctx);
    await expect(
      hooks.get("tool_call")?.(operation, ctx),
    ).resolves.toBeUndefined();
    const defer = vi.fn(),
      prepare = vi.fn();
    listeners.get("pi-goal:before-auto-continue:v1")?.({ ...ordinary, defer });
    listeners.get("pi-goal:before-workflow-resume:v1")?.({
      ...ordinary,
      identity,
      prepare,
    });
    listeners.get("pi-goal:before-native-workflow-clear:v1")?.({
      ...ordinary,
      prepare,
    });
    expect(defer).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(records.readBinding("bound")?.goalId).toBe("bound");
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
