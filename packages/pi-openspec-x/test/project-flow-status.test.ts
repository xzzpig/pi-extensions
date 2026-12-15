import * as fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  createCurrentChangeReader,
  createProjectFlowSnapshot,
  createProjectFlowStatus,
} from "../src/project-flow-status.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import { projectRecords } from "../src/project-records.ts";
import { makeTempDir } from "./helpers.ts";

const goal = vi.hoisted(() => ({
  identity: vi.fn(),
  focus: vi.fn(),
  load: vi.fn(),
  control: vi.fn(),
}));
vi.mock("../src/dependencies.ts", async (original) => ({
  ...(await original<typeof import("../src/dependencies.ts")>()),
  goalXAvailability: () => ({ available: true }),
  loadGoalWorkflowPeerFacet: goal.load,
  loadGoalWorkflowControlFacet: goal.control,
  readGoalWorkflowService: () => ({
    getIdentity: goal.identity,
    getFocus: goal.focus,
  }),
}));

let cwd: string;
const leaf = vi.fn(() => "leaf");
const observeActivity = vi.fn();
const snapshot = createProjectFlowSnapshot({ observeActivity });
const status = createProjectFlowStatus({ observeActivity });
const source = {
  requestId: "req",
  nodeId: "node",
  ownerRunId: "owner",
  runId: "run",
};
const ctx = () =>
  ({
    cwd,
    sessionManager: {
      getSessionId: () => "session",
      getLeafId: leaf,
      getSessionFile: () => "session.jsonl",
    },
  }) as unknown as ExtensionContext;

function createPlan(changeId: string) {
  const dir = path.join(cwd, "openspec/changes", changeId);
  fs.mkdirSync(path.join(dir, "specs"), { recursive: true });
  for (const file of [
    "proposal.md",
    "requirements.md",
    "design.md",
    "specs/demo.md",
  ])
    fs.writeFileSync(path.join(dir, file), "Original content\n");
  fs.writeFileSync(path.join(dir, "tasks.md"), "- [ ] 1.1 Demo\n");
  return dir;
}

function recordReview(changeId: string) {
  const { revisionHash } = readPlanRevision(cwd, changeId);
  projectRecords(cwd).writeReview({
    changeId,
    revisionHash,
    source,
    verdict: "OKAY",
  });
  return revisionHash;
}

beforeEach(() => {
  cwd = fs.realpathSync(makeTempDir("opsx-status-"));
  observeActivity.mockReset();
  leaf.mockReset().mockReturnValue("leaf");
  goal.identity.mockReset();
  goal.focus.mockReset().mockReturnValue(null);
  goal.control.mockReset().mockResolvedValue({
    getGoalWorkflowControl: () => ({}),
  });
  goal.load
    .mockReset()
    .mockResolvedValue({ getGoalWorkflowControl: () => ({}) });
  createPlan("change-a");
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

test.each([
  ["plan", "planning"],
  ["direct", "implementing"],
  ["agent", "implementing"],
])(
  "reports active %s separately from the ability to continue",
  async (mode, phase) => {
    observeActivity.mockReturnValue({
      changeId: "change-a",
      mode,
      canContinue: false,
    });
    await expect(snapshot(ctx())).resolves.toMatchObject({
      changeId: "change-a",
      phase,
      blocker: expect.stringContaining("policy or ownership"),
    });
    expect(goal.load).not.toHaveBeenCalled();
  },
);

test("an unfocused project with a reviewed change does not acquire an association", async () => {
  recordReview("change-a");
  await expect(snapshot(ctx())).resolves.toBeUndefined();
  await expect(status(ctx())).resolves.toContain(
    "No OpenSpec change is active",
  );
  await expect(status(ctx(), "change-a")).resolves.toBe(
    "OpenSpec change-a: not active in this session; independent review OKAY.",
  );
});

test("reads only the focused goal's binding and retains explicit change queries", async () => {
  const revisionHash = recordReview("change-a");
  projectRecords(cwd).bindGoal({
    changeId: "change-a",
    goalId: "bound-goal",
    mode: "direct",
    revisionHash,
  });
  goal.identity.mockReturnValue({ goalId: "unrelated-goal" });
  await expect(snapshot(ctx())).resolves.toBeUndefined();
  goal.identity.mockReturnValue({ goalId: "bound-goal" });
  await expect(snapshot(ctx())).resolves.toMatchObject({
    changeId: "change-a",
    phase: "bound",
    review: { kind: "current", verdict: "OKAY" },
  });
  createPlan("change-b");
  await expect(status(ctx(), "change-b")).resolves.toBe(
    "OpenSpec change-b: not active in this session; independent review unconfirmed.",
  );
});

test("rereads the current revision and never carries an old verdict over to changed artifacts", async () => {
  const revisionHash = recordReview("change-a");
  await expect(snapshot(ctx(), "change-a")).resolves.toMatchObject({
    review: { kind: "current", verdict: "OKAY" },
  });
  fs.writeFileSync(
    path.join(cwd, "openspec/changes/change-a/design.md"),
    "Different design\n",
  );
  await expect(snapshot(ctx(), "change-a")).resolves.toMatchObject({
    review: { kind: "unconfirmed" },
  });
  fs.writeFileSync(
    path.join(cwd, "openspec/changes/change-a/design.md"),
    "Original content\n",
  );
  fs.writeFileSync(
    path.join(cwd, `.pi/opsx/reviews/change-a-${revisionHash}.json`),
    "not json",
  );
  await expect(snapshot(ctx(), "change-a")).resolves.toMatchObject({
    review: { kind: "unavailable" },
  });
  expect(await status(ctx(), "change-a")).not.toContain("OKAY");
});

test("rejects a stale binding lookup after a branch change", async () => {
  goal.load.mockImplementationOnce(async () => {
    leaf.mockReturnValue("new-branch");
    return { getGoalWorkflowControl: () => ({}) };
  });
  await expect(snapshot(ctx())).rejects.toThrow(
    "Context changed while reading status",
  );
  expect(goal.identity).not.toHaveBeenCalled();
});

test("a replan does not display an OKAY from an earlier review of the same artifacts", async () => {
  recordReview("change-a");
  observeActivity.mockReturnValue({
    changeId: "change-a",
    mode: "plan",
    token: "new-plan",
    replanId: "new-replan",
    canContinue: true,
  });
  await expect(snapshot(ctx())).resolves.toMatchObject({
    activityToken: "new-plan",
    review: { kind: "unconfirmed" },
  });
});

const prepareCurrent = createCurrentChangeReader(
  { getAllTools: () => [], getCommands: () => [] },
  { observeActivity },
);
const current = async (context: ExtensionContext) =>
  (await prepareCurrent(context))();
const focus = {
  sessionId: "session",
  goalId: "bound-goal",
  status: "paused",
  focusRevision: 2,
  goalRevision: "goal-revision",
};

test("active association wins without reading Goal-X or the plan", async () => {
  observeActivity.mockReturnValue({
    changeId: "missing-artifacts",
    token: "owner",
  });
  await expect(current(ctx())).resolves.toEqual({
    kind: "activity",
    changeId: "missing-artifacts",
    token: "owner",
  });
  expect(goal.control).not.toHaveBeenCalled();
});

test("uses only a focused unfinished binding in this project without reading the plan", async () => {
  goal.focus.mockReturnValue(focus);
  const revisionHash = readPlanRevision(cwd, "change-a").revisionHash;
  projectRecords(cwd).bindGoal({
    changeId: "change-a",
    goalId: focus.goalId,
    mode: "direct",
    revisionHash,
  });
  fs.rmSync(path.join(cwd, "openspec/changes/change-a/tasks.md"));
  const binding = projectRecords(cwd).readBinding(focus.goalId)!;
  await expect(current(ctx())).resolves.toEqual({
    kind: "binding",
    changeId: "change-a",
    focus,
    binding,
  });
  const replan = projectRecords(cwd).beginReplan(binding, focus.sessionId);
  await expect(current(ctx())).resolves.toEqual({
    kind: "binding",
    changeId: "change-a",
    focus,
    binding: replan,
  });
  const other = makeTempDir("opsx-status-other-");
  try {
    await expect(current({ ...ctx(), cwd: other })).resolves.toEqual({
      kind: "none",
      focus,
    });
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
  goal.focus.mockReturnValue({ ...focus, status: "complete" });
  await expect(current(ctx())).resolves.toMatchObject({ kind: "none" });
});

test("distinguishes absent Goal-X, confirmed no focus, and unverified focus", async () => {
  goal.control.mockResolvedValueOnce({
    getGoalWorkflowControl: () => undefined,
  });
  await expect(current(ctx())).resolves.toEqual({
    kind: "none",
    focus: undefined,
  });
  await expect(current(ctx())).resolves.toEqual({ kind: "none", focus: null });
  goal.focus.mockReturnValue(undefined);
  await expect(current(ctx())).rejects.toThrow("Cannot confirm Goal-X focus");
  const exposed = createCurrentChangeReader(
    {
      getAllTools: () => [],
      getCommands: () => [
        {
          name: "goal-unfocus",
          source: "extension",
          sourceInfo: {
            path: "<fixture>",
            source: "fixture",
            scope: "temporary",
            origin: "top-level",
          },
        },
      ],
    },
    { observeActivity },
  );
  goal.control.mockRejectedValueOnce(new Error("incompatible peer"));
  await expect(exposed(ctx()).then((read) => read())).rejects.toThrow(
    "incompatible peer",
  );
});

test("refuses stale focus reads and does not treat a broken binding store as empty", async () => {
  goal.control.mockImplementationOnce(async () => {
    leaf.mockReturnValue("new-branch");
    return { getGoalWorkflowControl: () => ({}) };
  });
  await expect(current(ctx())).rejects.toThrow("Session or branch changed");
  expect(goal.focus).not.toHaveBeenCalled();
  fs.mkdirSync(path.join(cwd, ".pi"));
  fs.writeFileSync(path.join(cwd, ".pi/opsx"), "not a directory");
  goal.focus.mockReturnValue(focus);
  await expect(current(ctx())).rejects.toThrow(/\.pi\/opsx/);
});
