import { EventEmitter } from "node:events";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { registerFlowStatusPill } from "../src/flow-status-pill.ts";
import { OPSX_LIFECYCLE_CHANNEL } from "../src/lifecycle.ts";
import type { ProjectFlowSnapshot } from "../src/project-flow-status.ts";

const apiKey = Symbol.for("pi-starline.pill-api.v1");
const globals = globalThis as Record<symbol, unknown>;
const focusEvent = "pi-goal:focus-changed:v1";
const planning: ProjectFlowSnapshot = {
  changeId: "my-change-with-a-long-name-that-must-be-complete-in-details",
  phase: "planning",
  activityToken: "planner",
  review: { kind: "current", verdict: "OKAY" },
};

afterEach(() => {
  delete globals[apiKey];
});

function fixture(enabled = true) {
  const events = new EventEmitter();
  const hooks = new Map<
    string,
    (event: object, ctx: ExtensionContext) => unknown
  >();
  const pi = {
    on: (
      name: string,
      handler: (event: object, ctx: ExtensionContext) => unknown,
    ) => hooks.set(name, handler),
    events,
  } as unknown as ExtensionAPI;
  const read = vi
    .fn<(_ctx: ExtensionContext) => Promise<ProjectFlowSnapshot | undefined>>()
    .mockResolvedValue(planning);
  const close = vi.fn();
  const unregister = vi.fn();
  let click:
    | ((event: { ctx: ExtensionContext; pill?: unknown }) => Promise<void>)
    | undefined;
  const register = vi.fn((_key: string, action: typeof click) => {
    click = action;
    return unregister;
  });
  const showBubble = vi.fn(() => ({ close }));
  if (enabled) globals[apiKey] = { version: 1, register, showBubble };
  const beginReview = registerFlowStatusPill(pi, read);
  function session(id: string) {
    const leaf = vi.fn(() => "root");
    const setStatus = vi.fn();
    const ctx = {
      sessionManager: {
        getSessionId: () => id,
        getBranch: () => [{ id: leaf() }],
      },
      hasUI: true,
      ui: { setStatus },
    } as unknown as ExtensionContext;
    return {
      ctx,
      setStatus,
      leaf,
      run: (name: string) => hooks.get(name)?.({}, ctx),
      click: (pill?: unknown) => click?.({ ctx, pill }),
    };
  }
  return {
    events,
    read,
    showBubble,
    close,
    unregister,
    register,
    beginReview,
    session,
  };
}

test("without Starline the integration neither reads nor publishes a status", async () => {
  const f = fixture(false);
  const s = f.session("a");
  await s.run("session_start");
  f.events.emit(focusEvent, { version: 1, sessionId: "a" });
  f.events.emit(OPSX_LIFECYCLE_CHANNEL, {});
  await s.run("session_tree");
  expect(f.beginReview("a", "planner")).toBeUndefined();
  expect(f.read).not.toHaveBeenCalled();
  expect(s.setStatus).not.toHaveBeenCalled();
});

test("click rereads the current verdict and keeps the full change ID", async () => {
  const f = fixture();
  const s = f.session("a");
  await s.run("session_start");
  expect(f.register).toHaveBeenCalledWith("opsx", expect.any(Function));
  expect(s.setStatus).toHaveBeenLastCalledWith(
    "opsx",
    expect.stringMatching(/^OPSX · plan · .+…$/),
  );
  f.read.mockResolvedValue({
    ...planning,
    review: { kind: "unconfirmed" },
    blocker: "Isolation unavailable",
  });
  const anchor = { sentinel: Symbol() };
  await s.click(anchor);
  expect(f.showBubble).toHaveBeenCalledWith(
    s.ctx,
    {
      title: "OpenSpec flow",
      body: [
        `OpenSpec ${planning.changeId}: planning; Isolation unavailable; independent review unconfirmed.`,
      ],
      hint: "Esc to close",
    },
    anchor,
  );
});

test("review display belongs to the exact planner and is removed on disposal", async () => {
  const f = fixture();
  const s = f.session("a");
  await s.run("session_start");
  expect(f.beginReview("b", "planner")).toBeUndefined();
  const end = f.beginReview("a", "planner");
  await vi.waitFor(() =>
    expect(s.setStatus).toHaveBeenLastCalledWith(
      "opsx",
      expect.stringMatching(/^OPSX · review · /),
    ),
  );
  f.read.mockResolvedValue({ ...planning, activityToken: "replacement" });
  f.events.emit(OPSX_LIFECYCLE_CHANNEL, {});
  await vi.waitFor(() =>
    expect(s.setStatus).toHaveBeenLastCalledWith(
      "opsx",
      expect.stringMatching(/^OPSX · plan · /),
    ),
  );
  await s.run("session_shutdown");
  end?.();
  expect(s.setStatus).toHaveBeenLastCalledWith("opsx", undefined);
  expect(f.unregister).toHaveBeenCalledOnce();
});

test("all four phases are distinguishable within the default status width", async () => {
  const f = fixture();
  const s = f.session("a");
  const changeId = "add-report-summary";
  const snapshot = { ...planning, changeId };
  f.read.mockResolvedValue(snapshot);
  await s.run("session_start");
  const end = f.beginReview("a", "planner");
  await vi.waitFor(() =>
    expect(s.setStatus).toHaveBeenLastCalledWith(
      "opsx",
      `OPSX · review · ${changeId}`,
    ),
  );
  end?.();
  for (const phase of ["implementing", "bound"] as const) {
    f.read.mockResolvedValue({ ...snapshot, phase });
    await s.run("session_tree");
  }
  // These labels use single-column characters. Leave one column for the ellipsis.
  const visible = s.setStatus.mock.calls.flatMap(([, label]) =>
    typeof label === "string" ? [label.slice(0, 27)] : [],
  );
  expect(new Set(visible)).toEqual(
    new Set([
      "OPSX · plan · add-report-su",
      "OPSX · review · add-report-",
      "OPSX · impl · add-report-su",
      "OPSX · bound · add-report-s",
    ]),
  );
});

test("ending a review without a verdict closes open details and invalidates a pending click", async () => {
  const f = fixture();
  const s = f.session("a");
  await s.run("session_start");
  const end = f.beginReview("a", "planner");
  await vi.waitFor(() =>
    expect(s.setStatus).toHaveBeenLastCalledWith(
      "opsx",
      expect.stringMatching(/^OPSX · review · /),
    ),
  );
  await s.click();
  expect(f.showBubble).toHaveBeenCalledWith(
    s.ctx,
    expect.objectContaining({
      body: expect.arrayContaining(["Complete plan review in progress."]),
    }),
    undefined,
  );

  let finish!: (snapshot: ProjectFlowSnapshot) => void;
  f.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = s.click();
  f.read.mockResolvedValue({ ...planning, review: { kind: "unconfirmed" } });
  // Failure and cancellation run the cleanup callback with no review_verdict event.
  end?.();
  expect(f.close).toHaveBeenCalledOnce();
  finish(planning);
  await pending;
  expect(f.showBubble).toHaveBeenCalledTimes(1);
  await vi.waitFor(() =>
    expect(s.setStatus).toHaveBeenLastCalledWith(
      "opsx",
      expect.stringMatching(/^OPSX · plan · /),
    ),
  );
  await s.click();
  expect(f.showBubble).toHaveBeenLastCalledWith(
    s.ctx,
    expect.objectContaining({
      body: [
        `OpenSpec ${planning.changeId}: planning; independent review unconfirmed.`,
      ],
    }),
    undefined,
  );
});

test("focus refresh is session-scoped and closes stale details; no inferred association", async () => {
  const f = fixture();
  const s = f.session("a");
  f.read.mockResolvedValue({ ...planning, phase: "bound" });
  await s.run("session_start");
  await s.click();
  f.read.mockResolvedValue(undefined);
  f.events.emit(focusEvent, { version: 1, sessionId: "b" });
  expect(f.close).not.toHaveBeenCalled();
  expect(s.setStatus).toHaveBeenLastCalledWith(
    "opsx",
    expect.stringMatching(/^OPSX · bound · /),
  );
  f.events.emit(focusEvent, { version: 1, sessionId: "a" });
  expect(f.close).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(3));
  expect(s.setStatus).toHaveBeenLastCalledWith("opsx", undefined);
});

test("branch ABA and session switch discard late click and status reads", async () => {
  const f = fixture();
  const a = f.session("a");
  await a.run("session_start");
  let finish!: (snapshot: ProjectFlowSnapshot) => void;
  f.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const click = a.click();
  f.read.mockResolvedValue(undefined);
  a.leaf.mockReturnValue("other");
  await a.run("session_tree");
  a.leaf.mockReturnValue("root");
  await a.run("session_tree");
  finish(planning);
  await click;
  expect(f.showBubble).not.toHaveBeenCalled();

  f.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = a.run("session_tree");
  await Promise.resolve();
  await a.run("session_shutdown");
  const b = f.session("b");
  await b.run("session_start");
  finish(planning);
  await pending;
  expect(a.setStatus).toHaveBeenLastCalledWith("opsx", undefined);
  expect(b.setStatus).toHaveBeenLastCalledWith("opsx", undefined);
});
