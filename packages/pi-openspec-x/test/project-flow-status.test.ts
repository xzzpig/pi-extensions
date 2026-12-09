import * as fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  createProjectFlowSnapshot,
  createProjectFlowStatus,
} from "../src/project-flow-status.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import { projectRecords } from "../src/project-records.ts";
import { makeTempDir } from "./helpers.ts";

const goal = vi.hoisted(() => ({ identity: vi.fn(), load: vi.fn() }));
vi.mock("../src/dependencies.ts", async (original) => ({
  ...(await original<typeof import("../src/dependencies.ts")>()),
  goalXAvailability: () => ({ available: true }),
  loadGoalWorkflowPeerFacet: goal.load,
  readGoalWorkflowService: () => ({ getIdentity: goal.identity }),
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
    sessionManager: { getSessionId: () => "session", getLeafId: leaf },
  }) as unknown as ExtensionContext;

function createPlan(changeId: string) {
  const dir = path.join(cwd, "openspec/changes", changeId);
  fs.mkdirSync(path.join(dir, "specs"), { recursive: true });
  for (const file of ["proposal.md", "design.md", "specs/demo.md"])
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
