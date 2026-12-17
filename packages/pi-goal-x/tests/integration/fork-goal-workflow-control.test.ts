import { requestGoalWorkflowClear } from "../../extensions/goal-workflow-clear.ts";
import {
  GOAL_WORKFLOW_BEFORE_RESUME_EVENT,
  resumeWithWorkflowPreparation,
  type GoalWorkflowResumeEvent,
} from "../../extensions/goal-workflow-resume.ts";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  captureChangeBaseline,
  readChangeBaseline,
  writeChangeBaselineIfAbsent,
} from "../../extensions/goal-change-baseline.ts";
import { readActiveGoalPoolView } from "../../extensions/storage/goal-files.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { getGoalWorkflowControl } from "../../extensions/goal-workflow-control.ts";
import {
  parseGoalFile,
  serializeGoalFile,
} from "../../extensions/storage/goal-files.ts";
import { fixture } from "./fork-workflow-fixture.ts";
import { GOAL_FOCUS_CHANGED_EVENT } from "../../extensions/fork-goal-focus-notification.ts";
function files(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true })
    .filter((name): name is string => typeof name === "string")
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => fs.readFileSync(path.join(root, name), "utf8"));
}

test("native focus changes notify the owning session without controlling it", async () => {
  const notifications: unknown[] = [];
  let throwOnNotification = false;
  const f = await fixture(0, {
    setup(core) {
      core.pi.events.on(GOAL_FOCUS_CHANGED_EVENT, (notification) => {
        notifications.push(notification);
        if (throwOnNotification) throw new Error("broken observer");
      });
    },
  });
  try {
    const before = f.control.getIdentity();
    assert.ok(before);
    notifications.length = 0;
    await f.session.prompt("/goal-focus");
    assert.deepEqual(notifications, []);
    throwOnNotification = true;
    await f.session.prompt("/goal-unfocus");
    assert.equal(f.control.getFocus?.(), null);
    await f.session.prompt("/goal-focus");
    assert.equal(f.control.getIdentity()?.goalId, before.goalId);
    assert.equal(f.control.getIdentity()?.status, before.status);
    assert.deepEqual(notifications, [
      { version: 1, sessionId: f.sessionId },
      { version: 1, sessionId: f.sessionId },
    ]);
    assert.ok(notifications.every(Object.isFrozen));
  } finally {
    await f.close();
  }
});

test("confirmed native unfocus rejects stale branch and identity without changing goals", async () => {
  const f = await fixture();
  const identity = f.control.getFocus?.();
  assert.ok(identity);
  assert.ok(f.control.unfocus);
  const branch = {
    sessionFile: f.session.sessionManager.getSessionFile(),
    leafId: f.session.sessionManager.getLeafId(),
  };
  const before = files(f.goalsRoot);
  assert.throws(
    () => f.control.unfocus!(identity, { ...branch, leafId: "old-leaf" }),
    /changed before unfocus/,
  );
  assert.throws(
    () =>
      f.control.unfocus!({ ...identity, sessionId: "other-session" }, branch),
    /changed before unfocus/,
  );
  assert.deepEqual(f.control.getFocus?.(), identity);
  assert.deepEqual(files(f.goalsRoot), before);
  assert.equal(f.control.unfocus(identity, branch), true);
  assert.equal(f.control.getFocus?.(), null);
  assert.equal(f.control.getIdentity(), undefined);
  const focusEntry = f
    .entries()
    .findLast(
      (entry) =>
        entry.type === "custom" && entry.customType === "pi-goal-focus",
    );
  assert.ok(focusEntry?.type === "custom");
  assert.partialDeepStrictEqual(focusEntry.data, {
    focusedGoalId: null,
    reason: "unfocused",
  });
  assert.match(files(f.goalsRoot).join("\n"), /"status":\s*"active"/);
  await f.close();
  assert.equal(f.control.getFocus?.(), undefined);
});

test("native focused pause/resume confirms persisted state without exposing core", async () => {
  const f = await fixture();
  assert.deepEqual(Object.keys(f.control).sort(), [
    "getFocus",
    "getIdentity",
    "getSnapshot",
    "handoffPaused",
    "request",
    "unfocus",
    "version",
  ]);
  assert.ok(Object.isFrozen(f.control));
  const before = f.control.getIdentity()!;
  assert.ok(Object.isFrozen(before));
  assert.equal(before.status, "active");
  const paused = await f.control.request({
    kind: "pause",
    identity: before,
    reason: "fixture wait",
  });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.equal(f.control.getIdentity()?.status, "paused");
  assert.match(files(f.goalsRoot).join("\n"), /"status":\s*"paused"/);
  const resumed = await f.control.request({
    kind: "resume",
    identity: f.control.getIdentity()!,
    reason: "explicit fixture resume",
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(f.control.getIdentity()?.goalId, before.goalId);
  assert.equal(f.control.getIdentity()?.status, "active");
  assert.match(files(f.goalsRoot).join("\n"), /"status":\s*"active"/);
});

test("explicit idle pause confirms a paused goal with buffered native accounting", async () => {
  const f = await fixture();
  const first = await f.control.request({
    kind: "pause",
    identity: f.control.getIdentity()!,
    reason: "Escape-equivalent native pause",
  });
  assert.ok(first.ok);
  const before = files(f.goalsRoot);
  await f.session.prompt("/fixture-buffer-paused");
  const pending = f.control.getSnapshot()!;
  assert.equal(pending.turnBuffered, true);
  assert.equal(pending.identity.status, "paused");
  assert.deepEqual(files(f.goalsRoot), before, "snapshot itself is read-only");
  const stale = await f.control.request({
    kind: "pause",
    identity: first.identity,
    reason: "stale exit",
  });
  assert.equal(stale.ok, false);
  assert.deepEqual(files(f.goalsRoot), before);

  const exit = await f.control.request({
    kind: "pause",
    identity: pending.identity,
    reason: "explicit idle exit",
  });
  assert.ok(exit.ok, JSON.stringify(exit));
  assert.deepEqual(f.control.getIdentity(), exit.identity);
  assert.equal(exit.identity.goalId, first.identity.goalId);
  assert.equal(exit.identity.focusRevision, first.identity.focusRevision);
  assert.equal(exit.identity.status, "paused");
  assert.notEqual(exit.identity.goalRevision, pending.identity.goalRevision);
  assert.equal(f.control.getSnapshot()?.turnBuffered, false);
  assert.match(files(f.goalsRoot).join("\n"), /"tokensUsed":\s*12/);
});

test("idle pause never overwrites a conflicting persisted revision", async () => {
  const f = await fixture();
  assert.ok(
    (
      await f.control.request({
        kind: "pause",
        identity: f.control.getIdentity()!,
        reason: "native pause",
      })
    ).ok,
  );
  await f.session.prompt("/fixture-buffer-paused");
  const input = f.control.getSnapshot()!;
  assert.equal(input.turnBuffered, true);
  const name = fs
    .readdirSync(f.goalsRoot)
    .find((file) => file.startsWith("active_goal_") && file.endsWith(".md"));
  assert.ok(name);
  const target = path.join(f.goalsRoot, name);
  const disk = parseGoalFile(target);
  assert.ok(disk);
  const external = serializeGoalFile({
    ...disk,
    revision: (disk.revision ?? 0) + 1,
    objective: "Conflicting disk revision",
  });
  fs.writeFileSync(target, external);
  const result = await f.control.request({
    kind: "pause",
    identity: input.identity,
    reason: "idle exit after another writer changed the record",
  });
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(target, "utf8"), external);
});

test("wrong session/goal/revision and stale requests cannot mutate the target", async () => {
  const f = await fixture();
  const i = f.control.getIdentity()!;
  const disk = files(f.goalsRoot);
  for (const identity of [
    { ...i, sessionId: "foreign" },
    { ...i, goalId: "foreign" },
    { ...i, focusRevision: i.focusRevision + 1 },
    { ...i, goalRevision: "0".repeat(64) },
  ]) {
    assert.equal(
      (
        await f.control.request({
          kind: "pause",
          identity,
          reason: "invalid target",
        })
      ).ok,
      false,
    );
  }
  assert.deepEqual(files(f.goalsRoot), disk);
  assert.equal(
    (await f.control.request({ kind: "pause", identity: i, reason: "valid" }))
      .ok,
    true,
  );
  assert.equal(
    (await f.control.request({ kind: "resume", identity: i, reason: "stale" }))
      .ok,
    false,
  );
  assert.equal(f.control.getIdentity()?.status, "paused");
});

test("focus changes reject old identities and no-focus never enters chooseOpenGoal", async () => {
  const f = await fixture();
  const old = f.control.getIdentity()!;
  await f.session.prompt("/fixture-other-goal");
  const current = f.control.getIdentity()!;
  assert.notEqual(old.goalId, current.goalId);
  const disk = files(f.goalsRoot);
  assert.equal(
    (
      await f.control.request({
        kind: "pause",
        identity: old,
        reason: "old focus",
      })
    ).ok,
    false,
  );
  assert.deepEqual(files(f.goalsRoot), disk);
  await f.session.prompt("/fixture-unfocus");
  assert.equal(f.control.getIdentity(), undefined);
  assert.equal(f.control.getSnapshot(), undefined);
  const unfocusedDisk = files(f.goalsRoot);
  assert.equal(
    (
      await f.control.request({
        kind: "resume",
        identity: current,
        reason: "no selection",
      })
    ).ok,
    false,
  );
  assert.equal(f.control.getIdentity(), undefined);
  assert.deepEqual(files(f.goalsRoot), unfocusedDisk);
});

test("native allowance refusal is not success even when status was already active", async () => {
  const f = await fixture(0);
  const before = f.control.getIdentity()!;
  const disk = files(f.goalsRoot);
  const result = await f.control.request({
    kind: "resume",
    identity: before,
    reason: "refused",
  });
  assert.equal(result.ok, false);
  assert.deepEqual(files(f.goalsRoot), disk);
});

test("shutdown retires facade and stale references cannot act", async () => {
  const f = await fixture();
  const identity = f.control.getIdentity()!;
  await f.close();
  assert.equal(getGoalWorkflowControl(f.sessionId), undefined);
  assert.equal(f.control.getIdentity(), undefined);
  assert.equal(
    (await f.control.request({ kind: "pause", identity, reason: "retired" }))
      .ok,
    false,
  );
});

test("read-only identity queries do not write files or change focus/revision", async () => {
  const f = await fixture();
  const before = f.control.getIdentity();
  const disk = files(f.goalsRoot);
  for (let n = 0; n < 10; n++)
    assert.deepEqual(f.control.getIdentity(), before);
  assert.deepEqual(files(f.goalsRoot), disk);
});

test("logical revision rejects buffered ABA despite the same native numeric revision", async () => {
  const f = await fixture();
  await f.session.prompt("/fixture-buffer-aba");
  const stale = f.bufferedIdentity();
  assert.ok(stale);
  assert.notEqual(stale.goalRevision, f.control.getIdentity()?.goalRevision);
  const disk = files(f.goalsRoot);
  assert.equal(
    (
      await f.control.request({
        kind: "pause",
        identity: stale,
        reason: "stale buffered identity",
      })
    ).ok,
    false,
  );
  assert.deepEqual(files(f.goalsRoot), disk);
});

test("overlapping controls do not execute a second native action", async () => {
  const f = await fixture();
  const identity = f.control.getIdentity()!;
  const first = f.control.request({ kind: "pause", identity, reason: "first" });
  const second = await f.control.request({
    kind: "resume",
    identity,
    reason: "overlap",
  });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "busy");
  assert.equal((await first).ok, true);
  assert.equal(f.control.getIdentity()?.status, "paused");
});

test("spent native token budget cannot be renewed by workflow resume", async () => {
  const f = await fixture();
  await f.session.prompt("/fixture-exhaust-budget");
  const identity = f.control.getIdentity()!;
  const disk = files(f.goalsRoot);
  const result = await f.control.request({
    kind: "resume",
    identity,
    reason: "spent budget",
  });
  assert.equal(result.ok, false);
  assert.deepEqual(files(f.goalsRoot), disk);
});

test("logical snapshot is frozen and retired without writes", async () => {
  const f = await fixture(),
    disk = files(f.goalsRoot);
  const snap = f.control.getSnapshot();
  assert.ok(snap);
  assert.equal(snap.version, 1);
  assert.equal(snap.objective, "Ordinary fixture goal without opsx marker");
  assert.deepEqual(snap.identity, f.control.getIdentity());
  assert.ok(Object.isFrozen(snap));
  assert.ok(Object.isFrozen(snap.identity));
  assert.equal(Reflect.set(snap, "objective", "changed"), false);
  assert.equal(Reflect.set(snap.identity, "goalId", "foreign"), false);
  assert.deepEqual(files(f.goalsRoot), disk);
  await f.close();
  assert.equal(f.control.getSnapshot(), undefined);
});

test("snapshot sees buffered logical objective without flushing old disk", async () => {
  const snapshots: NonNullable<
    ReturnType<
      NonNullable<ReturnType<typeof getGoalWorkflowControl>>["getSnapshot"]
    >
  >[] = [];
  const f = await fixture(10, {
    setup(core) {
      core.pi.registerCommand("fixture-logical-snapshot", {
        description: "Real buffer snapshot boundary",
        handler: async (_args, ctx) => {
          const control = getGoalWorkflowControl(
            ctx.sessionManager.getSessionId(),
          )!;
          snapshots.push(control.getSnapshot()!);
          const beforeDisk = files(f.goalsRoot);
          core.goalService.beginTurn(ctx, core.state.focusedGoalId);
          assert.ok(
            core.goalService.apply(ctx, {
              mutate: (g) => ({
                ...g,
                objective: "First buffered logical objective",
              }),
            }).ok,
          );
          snapshots.push(control.getSnapshot()!);
          assert.equal(snapshots.at(-1)?.turnBuffered, true);
          assert.equal(core.goalService.isTurnBuffered(), true);
          assert.deepEqual(files(f.goalsRoot), beforeDisk);
          assert.ok(
            core.goalService.apply(ctx, {
              mutate: (g) => ({
                ...g,
                objective: "Second buffered logical objective",
              }),
            }).ok,
          );
          snapshots.push(control.getSnapshot()!);
          assert.deepEqual(files(f.goalsRoot), beforeDisk);
          core.goalService.flushTurn(ctx);
        },
      });
    },
  });
  await f.session.prompt("/fixture-logical-snapshot");
  const [before, first, second] = snapshots;
  assert.ok(before);
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.objective, "First buffered logical objective");
  assert.equal(second.objective, "Second buffered logical objective");
  assert.notEqual(before.identity.goalRevision, first.identity.goalRevision);
  assert.notEqual(first.identity.goalRevision, second.identity.goalRevision);
  assert.match(
    files(f.goalsRoot).join("\n"),
    /Second buffered logical objective/,
  );
});

test("snapshot capture rejects a focus change within its synchronous boundary", async () => {
  const f = await fixture(10, {
    setup(core) {
      core.pi.registerCommand("fixture-changing-snapshot", {
        description: "Inject native focus transition at snapshot boundary",
        handler: async (_args, ctx) => {
          const control = getGoalWorkflowControl(
            ctx.sessionManager.getSessionId(),
          )!;
          const original = core.goalService.isTurnBuffered.bind(
            core.goalService,
          );
          let fired = false;
          core.goalService.isTurnBuffered = () => {
            if (!fired) {
              fired = true;
              core.focus.setFocus(null, ctx, "unfocused");
            }
            return original();
          };
          try {
            assert.equal(control.getSnapshot(), undefined);
            assert.equal(fired, true);
          } finally {
            core.goalService.isTurnBuffered = original;
          }
        },
      });
    },
  });
  await f.session.prompt("/fixture-changing-snapshot");
  assert.equal(f.control.getIdentity(), undefined);
});

test("logical snapshot over the existing identity budget is unavailable, not truncated", async () => {
  const f = await fixture(10, {
    setup(core) {
      core.pi.registerCommand("fixture-snapshot-budget", {
        description: "Real buffered goal size boundary",
        handler: async (_args, ctx) => {
          const control = getGoalWorkflowControl(
            ctx.sessionManager.getSessionId(),
          )!;
          const old = core.state.goal?.objective;
          assert.ok(old);
          const disk = files(f.goalsRoot);
          core.goalService.beginTurn(ctx, core.state.focusedGoalId);
          try {
            assert.ok(
              core.goalService.apply(ctx, {
                mutate: (g) => ({
                  ...g,
                  objective: "x".repeat(4 * 1024 * 1024),
                }),
              }).ok,
            );
            assert.equal(control.getSnapshot(), undefined);
            assert.equal(core.goalService.isTurnBuffered(), true);
            assert.deepEqual(files(f.goalsRoot), disk);
          } finally {
            assert.ok(
              core.goalService.apply(ctx, {
                mutate: (g) => ({ ...g, objective: old }),
              }).ok,
            );
            core.goalService.flushTurn(ctx);
          }
        },
      });
    },
  });
  await f.session.prompt("/fixture-snapshot-budget");
  assert.equal(
    f.control.getSnapshot()?.objective,
    "Ordinary fixture goal without opsx marker",
  );
});

test("timed out resume stays paused and releases only the late preparation", async () => {
  let finish!: () => void;
  let released = 0;
  let signal: AbortSignal | undefined;
  const f = await fixture(1, {
    setup(core) {
      core.pi.events.on(GOAL_WORKFLOW_BEFORE_RESUME_EVENT, (raw) => {
        const event = raw as GoalWorkflowResumeEvent;
        signal = event.signal;
        event.prepare(
          () =>
            new Promise((resolve) => {
              finish = () =>
                resolve({
                  ok: true,
                  isCurrent: () => true,
                  release() {
                    released++;
                  },
                });
            }),
        );
      });
      core.pi.registerCommand("fixture-deadline-resume", {
        description: "Resume deadline fixture",
        handler: async (_args, ctx) => {
          assert.equal(
            await resumeWithWorkflowPreparation(core, ctx, () => true, 20),
            false,
          );
        },
      });
    },
  });
  const paused = await f.control.request({
    kind: "pause",
    identity: f.control.getIdentity()!,
    reason: "fixture pause",
  });
  assert.equal(paused.ok, true);
  await f.session.prompt("/fixture-deadline-resume");
  assert.equal(signal?.aborted, true);
  assert.equal(f.control.getIdentity()?.status, "paused");
  assert.equal(released, 0);
  finish();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(released, 1);
  assert.equal(f.control.getIdentity()?.status, "paused");
});

test("bound clear invokes only scoped preparation after native confirmation", async () => {
  const f = await fixture();
  let confirms = 0;
  let preparations = 0;
  let confirm = false;
  f.session.extensionRunner.setUIContext(
    {
      ...f.session.extensionRunner.getUIContext(),
      async confirm(title) {
        assert.equal(title, "Clear goal?");
        confirms++;
        return confirm;
      },
      async select() {
        assert.fail("Bound clear must not use the ordinary rollback prompt");
      },
    },
    "tui",
  );
  const identity = f.control.getIdentity()!;
  const request = (allow: boolean) =>
    requestGoalWorkflowClear(f.sessionId, {
      identity,
      async beforeArchive(assertCurrent) {
        assertCurrent();
        preparations++;
        return allow;
      },
    });
  assert.equal(await request(true), false);
  assert.equal(preparations, 0);
  confirm = true;
  assert.equal(await request(false), false);
  assert.deepEqual(f.control.getIdentity(), identity);
  assert.equal(await request(true), true);
  assert.equal(confirms, 3);
  assert.equal(preparations, 2);
  assert.equal(f.control.getIdentity(), undefined);
  await assert.rejects(request(true), /not idle and unchanged/);
});

test("bound rollback uses only the native execution window and writes the backup first", async () => {
  const f = await fixture();
  const { execFileSync } = await import("node:child_process");
  const { captureChangeBaseline, writeChangeBaselineIfAbsent } = await import(
    "../../extensions/goal-change-baseline.ts"
  );
  const { rollbackBoundGoal } = await import(
    "../../extensions/goal-workflow-rollback.ts"
  );
  const ctx = { cwd: f.root, goalStorageRoot: f.goalsRoot };
  const goalId = f.control.getIdentity()!.goalId;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: f.root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Rollback fixture");
  git("config", "user.email", "fixture@example.invalid");
  const file = path.join(f.root, "application.txt");
  const second = path.join(f.root, "second.txt");
  fs.writeFileSync(file, "baseline\n");
  fs.writeFileSync(second, "second baseline\n");
  git("add", "application.txt", "second.txt");
  const commit = git(
    "commit-tree",
    git("write-tree"),
    "-m",
    "Fixture baseline",
  );
  git("update-ref", "HEAD", commit);
  // Runtime fixture files are not managed by this execution window.
  fs.appendFileSync(
    path.join(f.root, ".git", "info", "exclude"),
    "\n/agent/\n/goals/\n/.pi/\n",
  );
  const baseline = await captureChangeBaseline(ctx, goalId, {
    depth: 0,
    reason: "turn_start",
  });
  assert.ok(baseline);
  fs.writeFileSync(file, "current!\n");
  const noBaseline = await rollbackBoundGoal(
    ctx,
    goalId,
    () => {},
    async () => {},
  );
  assert.ok(!noBaseline.ok && noBaseline.stage === "before-write");
  assert.match(noBaseline.reason, /native execution-window baseline/);
  assert.equal(noBaseline.backup, null);
  assert.equal(fs.readFileSync(file, "utf8"), "current!\n");
  assert.ok(writeChangeBaselineIfAbsent(ctx, baseline));
  const nativeMissing = await rollbackBoundGoal(
    ctx,
    goalId,
    () => {},
    async () => {
      throw new Error("Cannot prove runner closure.");
    },
  );
  assert.equal(nativeMissing.ok, false);
  assert.equal(nativeMissing.backup, null);
  assert.equal(fs.readFileSync(file, "utf8"), "current!\n");
  const archive = path.join(f.goalsRoot, "archived");
  fs.writeFileSync(archive, "not an archive directory", { flag: "wx" });
  try {
    const blocked = await rollbackBoundGoal(
      ctx,
      goalId,
      () => {},
      async () => {},
    );
    assert.ok(!blocked.ok && blocked.stage === "before-write");
    assert.deepEqual(blocked.changed, []);
    assert.equal(fs.readFileSync(file, "utf8"), "current!\n");
  } finally {
    fs.rmSync(archive);
  }
  let check = 0;
  const shifted = await rollbackBoundGoal(
    ctx,
    goalId,
    () => {},
    async () => {
      if (++check === 2) fs.writeFileSync(file, "changed!\n");
    },
  );
  assert.ok(!shifted.ok && shifted.stage === "before-write" && shifted.backup);
  assert.match(shifted.reason, /changed while writing the backup/);
  assert.equal(fs.readFileSync(file, "utf8"), "changed!\n");
  // Make this retry's backup directory distinct from the snapshot intentionally preserved by the failed attempt.
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  const result = await rollbackBoundGoal(
    ctx,
    goalId,
    () => {},
    async () => {},
  );
  assert.ok(result.ok && result.backup, JSON.stringify(result));
  assert.ok(fs.existsSync(path.join(result.backup, "manifest.json")));
  assert.equal(path.dirname(result.backup), path.join(f.goalsRoot, "archived"));
  assert.deepEqual(result.changed, [file]);
  assert.equal(fs.readFileSync(file, "utf8"), "baseline\n");
  assert.equal(git("rev-parse", "HEAD"), commit);

  fs.writeFileSync(file, "later first edit\n");
  fs.writeFileSync(second, "later second edit\n");
  const partial = await rollbackBoundGoal(
    ctx,
    goalId,
    () => {
      if (fs.readFileSync(file, "utf8") === "baseline\n")
        throw new Error("Native work changed before the next file.");
    },
    async () => {},
  );
  assert.ok(!partial.ok && partial.stage === "execution" && partial.backup);
  assert.match(partial.reason, /Native work changed/);
  assert.deepEqual(partial.changed, [file]);
  assert.equal(fs.readFileSync(file, "utf8"), "baseline\n");
  assert.equal(fs.readFileSync(second, "utf8"), "later second edit\n");
  assert.ok(fs.existsSync(path.join(partial.backup, "manifest.json")));
  assert.equal(f.control.getIdentity()?.goalId, goalId);
});

test("native successor stays hidden on failed binding and retries with the same ID, archiving the source without rollback", async () => {
  let failPublish = false;
  let command:
    | import("@earendil-works/pi-coding-agent").ExtensionContext
    | undefined;
  const f = await fixture(2, {
    setup(core) {
      const create = core.goalService.create.bind(core.goalService);
      core.goalService.create = (ctx, request) => {
        if (failPublish && request.goal.id.startsWith("successor-"))
          throw new Error("Injected failure after source archival");
        return create(ctx, request);
      };
      core.pi.registerCommand("capture-handoff-context", {
        description: "Capture a real workflow command context",
        handler: async (_args, ctx) => {
          command = ctx;
          const result = core.goalService.apply(ctx, {
            mutate: (goal) => ({
              ...goal,
              taskList: {
                tasks: [
                  {
                    id: "1",
                    title: "Previous task",
                    status: "complete",
                    evidence: "Original evidence",
                  },
                ],
                blockCompletion: true,
                proposedAt: goal.createdAt,
              },
            }),
          });
          assert.ok(result.ok);
        },
      });
    },
  });
  await f.session.prompt("/capture-handoff-context");
  assert.ok(command);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.root });
  git("init", "-q");
  const tracked = path.join(f.root, "tracked.txt");
  fs.writeFileSync(tracked, "baseline\n");
  git("add", "tracked.txt");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "baseline",
  );
  const active = f.control.getIdentity()!;
  const baseline = await captureChangeBaseline(command, active.goalId, {
    depth: 0,
    reason: "fixture",
  });
  assert.ok(baseline);
  assert.equal(writeChangeBaselineIfAbsent(command, baseline), true);
  fs.writeFileSync(tracked, "work before replan\n");
  const pause = await f.control.request({
    kind: "pause",
    identity: active,
    reason: "Prepare the handoff",
  });
  assert.ok(pause.ok);
  assert.ok(f.control.handoffPaused);
  const ids: string[] = [];
  const input = {
    version: 1 as const,
    source: pause.identity,
    handoffId: randomUUID(),
    objective: "Implement the new version",
    tasks: [{ id: "1", title: "Work on the new version" }],
    assertCurrent() {},
    bindPrepared(id: string) {
      ids.push(id);
      if (ids.length === 1) throw new Error("Injected binding failure");
    },
  };
  const autoConfirm = process.env.PI_GOAL_AUTO_CONFIRM;
  try {
    for (const setting of [undefined, "1"]) {
      if (setting === undefined) delete process.env.PI_GOAL_AUTO_CONFIRM;
      else process.env.PI_GOAL_AUTO_CONFIRM = setting;
      assert.deepEqual(await f.control.handoffPaused(command, input), {
        ok: false,
        code: "handoff-refused",
        reason: "The successor was not confirmed.",
      });
      assert.deepEqual(ids, []);
      assert.equal(f.control.getIdentity()?.goalId, active.goalId);
      assert.equal(f.control.getIdentity()?.status, "paused");
      assert.equal(fs.existsSync(path.join(f.goalsRoot, "archived")), false);
    }
  } finally {
    if (autoConfirm === undefined) delete process.env.PI_GOAL_AUTO_CONFIRM;
    else process.env.PI_GOAL_AUTO_CONFIRM = autoConfirm;
  }
  let interactiveConfirmations = 0;
  f.session.extensionRunner.setUIContext(
    {
      ...f.session.extensionRunner.getUIContext(),
      async select(_title, options) {
        interactiveConfirmations++;
        return options[0];
      },
    },
    "rpc",
  );
  const refused = await f.control.handoffPaused(command, input);
  assert.deepEqual(refused, {
    ok: false,
    code: "handoff-refused",
    reason: "Injected binding failure",
  });
  assert.equal(f.control.getIdentity()?.goalId, active.goalId);
  assert.equal(f.control.getIdentity()?.status, "paused");
  assert.deepEqual(
    [...readActiveGoalPoolView(command).values()].map(({ id }) => id),
    [active.goalId],
  );
  assert.equal(fs.existsSync(path.join(f.goalsRoot, "archived")), false);

  failPublish = true;
  const interrupted = await f.control.handoffPaused(command, input);
  assert.deepEqual(interrupted, {
    ok: false,
    code: "handoff-refused",
    reason: "Injected failure after source archival",
  });
  assert.deepEqual([...readActiveGoalPoolView(command).values()], []);
  assert.equal(f.control.getIdentity(), undefined);
  failPublish = false;
  const retry = { ...input, recover: true as const };
  const result = await f.control.handoffPaused(command, retry);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.identity.status, "paused");
  assert.notEqual(result.identity.goalId, active.goalId);
  assert.deepEqual(ids, Array(3).fill(result.identity.goalId));
  assert.equal(interactiveConfirmations, 2);
  assert.equal(f.control.getSnapshot()?.objective, input.objective);
  assert.equal(readChangeBaseline(command, active.goalId), undefined);
  assert.deepEqual(readChangeBaseline(command, result.identity.goalId), {
    ...baseline,
    goalId: result.identity.goalId,
  });
  const [archived] = fs.readdirSync(path.join(f.goalsRoot, "archived"));
  assert.ok(archived);
  const source = parseGoalFile(path.join(f.goalsRoot, "archived", archived));
  assert.equal(source?.id, active.goalId);
  assert.equal(source?.status, "paused");
  assert.equal(source?.taskList?.tasks[0]?.evidence, "Original evidence");
  const [successor] = [...readActiveGoalPoolView(command).values()];
  assert.equal(successor?.taskList?.tasks[0]?.status, "pending");
  assert.equal(successor?.taskList?.tasks[0]?.evidence, undefined);
  const repeated = await f.control.handoffPaused(command, retry);
  assert.ok(repeated.ok);
  assert.equal(repeated.identity.goalId, result.identity.goalId);
  assert.equal([...readActiveGoalPoolView(command).values()].length, 1);
  assert.equal(fs.readFileSync(tracked, "utf8"), "work before replan\n");
  assert.equal((await f.control.handoffPaused(command, input)).ok, false);
});
