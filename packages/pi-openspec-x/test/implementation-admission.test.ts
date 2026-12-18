import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  parseImplementationArguments,
  parseImplementationRequest,
  prepareImplementation,
} from "../src/implementation-admission.ts";
import { projectRecords } from "../src/project-records.ts";
import { registerImplementationEntry } from "../src/implementation-entry.ts";
import { loadOpenGoalBindingCheck } from "../src/implementation-replan.ts";
import { registerPlanEntry } from "../src/plan-entry.ts";
import {
  probeGoalXDependency,
  resetDependencyStateForTests,
} from "../src/dependencies.ts";
import { readPlanRevision } from "../src/plan-revision.ts";

let root: string, change: string;
const changeId = "change-a";
const source = {
  requestId: "request",
  nodeId: "node",
  ownerRunId: "owner",
  runId: "native-1",
};
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "lean-implementation-")),
  );
  change = path.join(root, "openspec", "changes", changeId);
  fs.mkdirSync(path.join(change, "specs"), { recursive: true });
  for (const relative of [
    "proposal.md",
    "requirements.md",
    "design.md",
    "tasks.md",
    "specs/cap.md",
  ])
    fs.writeFileSync(
      path.join(change, relative),
      relative === "tasks.md" ? "- [ ] 1.1 Implement\n" : "Requirements\n",
    );
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function decision(
  verdict: "OKAY" | "REJECT" | "ITERATE" = "OKAY",
  scope?: "delegation",
) {
  const { revisionHash } = readPlanRevision(root, changeId);
  projectRecords(root).writeReview({
    changeId,
    revisionHash,
    verdict,
    source,
    ...(scope ? { scope } : {}),
  });
  return revisionHash;
}
function context(
  select?: (options: string[]) => Promise<string | undefined>,
  leaf = () => "a",
  id = "session-a",
) {
  return {
    cwd: root,
    sessionManager: {
      getSessionId: () => id,
      getLeafId: leaf,
      getBranch: () => [{ id: leaf() }],
    } as ExtensionContext["sessionManager"],
    hasUI: !!select,
    ui: {
      select: vi.fn(async (_title: string, options: string[]) =>
        select?.(options),
      ),
    } as unknown as ExtensionContext["ui"],
  };
}

test("the current implementation entry refuses to queue startup when Goal-X is unavailable", async () => {
  decision();
  const sendUserMessage = vi.fn();
  const appendEntry = vi.fn();
  const pi = {
    on: vi.fn(),
    events: { on: vi.fn() },
    sendUserMessage,
    appendEntry,
  } as unknown as ExtensionAPI;
  try {
    await probeGoalXDependency(async () => {
      throw new Error("fixture: Goal-X is unavailable");
    });
    const impl = registerImplementationEntry(pi, registerPlanEntry(pi));
    await expect(
      impl.start("--direct change-a", context() as ExtensionContext),
    ).rejects.toThrow(/@xzzpig\/pi-goal-x/);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(appendEntry).not.toHaveBeenCalled();
    expect(projectRecords(root).hasBindings()).toBe(false);
  } finally {
    resetDependencyStateForTests();
  }
});

test("binding checks parse current Goal-X files and refuse malformed records", async () => {
  const { createGoal } = await import(
    "@xzzpig/pi-goal-x/extensions/goal-record.ts"
  );
  const { serializeGoalFile } = await import(
    "@xzzpig/pi-goal-x/extensions/storage/goal-file-format.ts"
  );
  const goal = createGoal({
    objective: "original",
    autoContinue: false,
    sisyphus: false,
  });
  const pool = path.join(root, ".pi", "goals");
  fs.mkdirSync(pool, { recursive: true });
  const file = path.join(pool, `active_goal_${goal.id}.md`);
  const check = await loadOpenGoalBindingCheck();
  const candidates = [{ goalId: goal.id }];
  fs.writeFileSync(file, serializeGoalFile(goal));
  expect(check(context(), candidates)).toBe(true);
  fs.writeFileSync(file, serializeGoalFile({ ...goal, status: "complete" }));
  expect(check(context(), candidates)).toBe(false);
  fs.writeFileSync(file, "not a goal");
  expect(() => check(context(), candidates)).toThrow(
    /Cannot interpret native goal file/,
  );
});

test("the default native goal pool must be readable before ruling out an existing binding", async () => {
  const pool = path.join(root, ".pi", "goals");
  fs.mkdirSync(pool, { recursive: true });
  const hasOpenBinding = await loadOpenGoalBindingCheck();
  const ctx = context();
  const candidates = [{ goalId: "original" }];
  expect(hasOpenBinding(ctx, candidates)).toBe(false);
  const readdir = mutableFs.readdirSync;
  const fault = vi
    .spyOn(mutableFs, "readdirSync")
    .mockImplementation((...args) => {
      if (args[0] === pool)
        throw Object.assign(new Error(`EACCES: ${pool}`), { code: "EACCES" });
      return Reflect.apply(readdir, mutableFs, args);
    });
  syncBuiltinESMExports();
  try {
    expect(() => hasOpenBinding(ctx, candidates)).toThrow(
      /Cannot verify open Goal-X bindings: Error: EACCES/,
    );
    expect(hasOpenBinding(ctx, [])).toBe(false);
  } finally {
    fault.mockRestore();
    syncBuiltinESMExports();
  }
  expect(hasOpenBinding(ctx, candidates)).toBe(false);
});

test("command parsing permits an omitted ID; admission still requires it", async () => {
  expect(parseImplementationArguments("")).toEqual({
    changeId: undefined,
    mode: undefined,
  });
  expect(parseImplementationArguments("--direct")).toEqual({
    changeId: undefined,
    mode: "direct",
  });
  expect(parseImplementationArguments("change-a --agent")).toEqual({
    changeId,
    mode: "agent",
  });
  expect(() => parseImplementationRequest("--direct")).toThrow(/Usage:/);
  const ctx = context();
  await expect(
    prepareImplementation(`--direct ${changeId}`, ctx),
  ).rejects.toThrow(/no confirmed independent OKAY/);
  decision();
  await expect(
    prepareImplementation(`--direct ${changeId}`, ctx),
  ).resolves.toMatchObject({ changeId, mode: "direct" });
  await expect(prepareImplementation(changeId, ctx)).resolves.toBeUndefined();
  expect(ctx.ui.select).not.toHaveBeenCalled();
});

test.each(["--direct --agent", "--agent --agent"])(
  "rejects conflicting mode flags: %s",
  (flags) => {
    expect(() => parseImplementationRequest(`${flags} change-a`)).toThrow(
      /Choose exactly one implementation mode/,
    );
  },
);

test.each([
  "../../elsewhere",
  "/tmp/outside",
  "a\\b",
  "a/b",
  "%2e%2e",
  "a\0b",
  "A",
  "a".repeat(129),
  "--unknown",
])(
  "rejects a single invalid implementation change ID before reading project files or starting: %j",
  async (id) => {
    const args = `--direct ${id}`;
    const invalidId =
      /Change id must be a 1–128 character lowercase kebab identifier/;
    // Pin the parser itself; the project resolver also validates IDs downstream.
    expect(() => parseImplementationRequest(args)).toThrow(invalidId);
    const sendUserMessage = vi.fn();
    const appendEntry = vi.fn();
    const service = vi.fn();
    const pi = {
      on: vi.fn(),
      events: { on: vi.fn() },
      sendUserMessage,
      appendEntry,
    } as unknown as ExtensionAPI;
    const plan = registerPlanEntry(pi, { service });
    const start = vi.spyOn(plan, "start");
    try {
      const impl = registerImplementationEntry(pi, plan);
      await expect(
        impl.start(args, context() as ExtensionContext),
      ).rejects.toThrow(invalidId);
      expect(start).not.toHaveBeenCalled();
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(appendEntry).not.toHaveBeenCalled();
      expect(service).not.toHaveBeenCalled();
      expect(projectRecords(root).hasBindings()).toBe(false);
    } finally {
      start.mockRestore();
    }
  },
);

test("never reads legacy approval or asks for a mode before a current independent OKAY", async () => {
  const ctx = context(async () => "unreachable");
  fs.writeFileSync(
    path.join(change, ".opsx-plan-review.jsonl"),
    '{"decision":"approved"}\n',
  );
  await expect(prepareImplementation(changeId, ctx)).rejects.toThrow(
    /no confirmed independent OKAY/,
  );
  decision("REJECT");
  await expect(
    prepareImplementation(`--agent ${changeId}`, ctx),
  ).rejects.toThrow(/no confirmed independent OKAY/);
  expect(ctx.ui.select).not.toHaveBeenCalled();
});

test("agent startup rechecks delegation scope even when the plan bytes are unchanged", async () => {
  const ctx = context();
  const revisionHash = decision("OKAY", "delegation");
  const start = await prepareImplementation(`--agent ${changeId}`, ctx);
  expect(start?.assertReviewed(ctx).revisionHash).toBe(revisionHash);
  expect(decision()).toBe(revisionHash);
  expect(() => start?.assertReviewed(ctx)).toThrow(
    /Independent review changed/,
  );
  await expect(
    prepareImplementation(`--direct ${changeId}`, ctx),
  ).resolves.toMatchObject({ mode: "direct" });
});

test("reuses only the exact project/version across sessions and never defaults a mode", async () => {
  fs.appendFileSync(
    path.join(change, "design.md"),
    "\n## 委托编排\n1.1: serial.\n",
  );
  const revisionHash = decision("OKAY", "delegation");
  await expect(
    prepareImplementation(changeId, context()),
  ).resolves.toBeUndefined();
  await expect(
    prepareImplementation(
      changeId,
      context(async (choices) => choices[0]),
    ),
  ).resolves.toBeUndefined();
  await expect(
    prepareImplementation(
      changeId,
      context(async () => undefined),
    ),
  ).resolves.toBeUndefined();
  await expect(
    prepareImplementation(
      changeId,
      context(async (choices) => choices[1]),
    ),
  ).resolves.toMatchObject({ mode: "direct" });
  await expect(
    prepareImplementation(
      `--agent ${changeId}`,
      context(undefined, undefined, "session-b"),
    ),
  ).resolves.toMatchObject({ mode: "agent", plan: { revisionHash } });
});

test("requires a fresh review if project contents or the selected branch change while choosing", async () => {
  decision();
  let leaf = "a";
  const branch = context(
    async (choices) => {
      leaf = "b";
      return choices[2];
    },
    () => leaf,
  );
  await expect(prepareImplementation(changeId, branch)).rejects.toThrow(
    /branch changed/,
  );
  const changed = context(async (choices) => {
    fs.appendFileSync(path.join(change, "design.md"), "semantic edit");
    return choices[1];
  });
  await expect(prepareImplementation(changeId, changed)).rejects.toThrow(
    /no confirmed independent OKAY/,
  );
});

test("queued startup rechecks the verdict; progress-only changes are not a new plan", async () => {
  decision();
  const ctx = context();
  const pending = await prepareImplementation(`--direct ${changeId}`, ctx);
  expect(pending).toBeDefined();
  if (!pending) return;
  fs.writeFileSync(path.join(change, "tasks.md"), "- [x] 1.1 Implement\n");
  expect(pending.assertReviewed(ctx).revisionHash).toBe(
    pending.plan.revisionHash,
  );
  decision("REJECT");
  expect(() => pending.assertReviewed(ctx)).toThrow(
    /no confirmed independent OKAY/,
  );
});

test("retry requires the prepared revision, not just an OKAY for the same replan", async () => {
  const review = (revisionHash: string) =>
    projectRecords(root).writeReview({
      changeId,
      revisionHash,
      verdict: "OKAY",
      source,
      replanId: "replan-one",
    });
  const preparedRevision = readPlanRevision(root, changeId).revisionHash;
  review(preparedRevision);
  const retry = () =>
    prepareImplementation(`--direct ${changeId}`, context(), {
      id: "replan-one",
      preparedRevision,
    });
  const spec = path.join(change, "specs", "cap.md");
  const original = fs.readFileSync(spec);
  fs.unlinkSync(spec);
  await expect(retry()).rejects.toThrow(
    /artifact.*missing.*Restore the planning artifacts/,
  );
  fs.writeFileSync(spec, "A different requirement.\n");
  review(readPlanRevision(root, changeId).revisionHash);
  await expect(retry()).rejects.toThrow(
    /no longer matches the prepared successor/,
  );
  fs.writeFileSync(spec, original);
  await expect(retry()).resolves.toMatchObject({
    plan: { revisionHash: preparedRevision },
  });
});

test("an already reviewed ordinary plan stays usable for direct but needs supplementation and re-review for agent", async () => {
  const old = decision();
  await expect(
    prepareImplementation("--agent change-a", context()),
  ).rejects.toThrow("/opsx:flow plan --agent change-a");
  await expect(
    prepareImplementation(
      "change-a",
      context(async (choices) => choices[2]),
    ),
  ).rejects.toThrow("/opsx:flow plan --agent change-a");
  await expect(
    prepareImplementation("--direct change-a", context()),
  ).resolves.toMatchObject({ mode: "direct", plan: { revisionHash: old } });
  fs.appendFileSync(
    path.join(change, "design.md"),
    "\n## 委托编排\n1.1: serial.\n",
  );
  await expect(
    prepareImplementation("--agent change-a", context()),
  ).rejects.toThrow("no confirmed independent OKAY");
  // Even a new ordinary review of the design containing orchestration is insufficient.
  decision();
  await expect(
    prepareImplementation(`--agent ${changeId}`, context()),
  ).rejects.toThrow(/covering delegation/);
  decision("ITERATE", "delegation");
  await expect(
    prepareImplementation(`--agent ${changeId}`, context()),
  ).rejects.toThrow(/no confirmed independent OKAY/);
  const reviewed = decision("OKAY", "delegation");
  expect(reviewed).not.toBe(old);
  const agent = await prepareImplementation(
    "--agent change-a",
    context(undefined, undefined, "replacement"),
  );
  expect(agent?.plan.revisionHash).toBe(reviewed);
  await expect(
    prepareImplementation(
      changeId,
      context(async (choices) => choices[2]),
    ),
  ).resolves.toMatchObject({ mode: "agent" });
  const choose = context(async (choices) => {
    fs.appendFileSync(
      path.join(change, "design.md"),
      "Changed during picker.\n",
    );
    decision();
    return choices[2];
  });
  await expect(prepareImplementation("change-a", choose)).rejects.toThrow(
    "Independent review changed",
  );
  expect(() =>
    agent?.assertReviewed(context(undefined, undefined, "replacement")),
  ).toThrow("Independent review changed");
});
