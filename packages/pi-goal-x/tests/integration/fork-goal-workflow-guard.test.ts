import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fork-workflow-fixture.ts";
import { runGoalCompletionFlow } from "../../extensions/goal-completion.ts";
import {
  registerGoalWorkflowGuard,
  type GoalWorkflowGuardPredicate,
} from "../../extensions/goal-workflow-guard.ts";

type Result = Awaited<ReturnType<typeof runGoalCompletionFlow>>;
async function completionFixture(
  mode: "approved" | "disabled" | "legacy" | "bypass" = "approved",
  duringAudit?: () => void,
) {
  let result: Result | undefined;
  let audits = 0;
  const f = await fixture(1, {
    legacySkip: mode === "legacy",
    settings: mode === "disabled" ? { auditor: { disabled: true } } : {},
    setup(core) {
      // Deterministic auditor dependency, NOT a live child/model or UI proof.
      // Everything around it (flow, guard, ledger, commit, storage) is production.
      core.dependencies.runCompletionAuditor = async () => {
        audits++;
        duringAudit?.();
        if (mode === "bypass")
          return {
            approved: false,
            disapproved: false,
            output: "",
            error: "Auditor aborted.",
          };
        return {
          approved: true,
          disapproved: false,
          output: "Deterministic unit approval",
        };
      };
      core.pi.registerCommand("fixture-finish", {
        description: "Run the real native completion orchestration",
        handler: async (_args, ctx) => {
          result = await runGoalCompletionFlow(core, ctx);
          core.auditMessages.flush(ctx, core.pi);
        },
      });
    },
  });
  return {
    ...f,
    audits: () => audits,
    result: () => result,
    finish: () => f.session.prompt("/fixture-finish"),
  };
}
function bind(
  f: Awaited<ReturnType<typeof completionFixture>>,
  predicate: GoalWorkflowGuardPredicate,
) {
  return registerGoalWorkflowGuard(
    f.sessionId,
    f.control.getIdentity()!.goalId,
    "fixture-owner",
    predicate,
  );
}
for (const mode of ["approved", "disabled", "legacy"] as const) {
  test(`${mode}: pre-audit refusal never starts audit or completes goal`, async () => {
    const f = await completionFixture(mode);
    const dispose = bind(f, () => ({
      ok: false,
      reason: "Awaiting human acceptance",
    }));
    try {
      await f.finish();
      assert.equal(f.audits(), 0);
      assert.equal(f.control.getIdentity()?.status, "active");
      assert.equal(f.result()?.terminate, false);
      assert.match(JSON.stringify(f.result()), /Awaiting human acceptance/);
    } finally {
      dispose();
    }
  });
  test(`${mode}: commit recheck blocks stale acceptance after an initially valid check`, async () => {
    const f = await completionFixture(mode);
    const stages: string[] = [];
    const dispose = bind(f, (_identity, context) => {
      assert.ok(Object.isFrozen(context));
      stages.push(context.stage);
      return context.stage === "before-audit"
        ? { ok: true }
        : { ok: false, reason: "Artifact version changed" };
    });
    try {
      await f.finish();
      assert.deepEqual(stages, ["before-audit", "before-commit"]);
      assert.equal(f.audits(), mode === "approved" ? 1 : 0);
      assert.equal(f.control.getIdentity()?.status, "active");
      assert.equal(f.result()?.terminate, false);
      assert.match(JSON.stringify(f.result()), /Artifact version changed/);
      assert.doesNotMatch(JSON.stringify(f.entries()), /Goal completed —/);
    } finally {
      dispose();
    }
  });
  test(`${mode}: ordinary goal without guard keeps native completion behavior`, async () => {
    const f = await completionFixture(mode);
    await f.finish();
    assert.equal(f.control.getIdentity()?.status, "complete");
    assert.equal(f.result()?.terminate, true);
    assert.equal(f.audits(), mode === "approved" ? 1 : 0);
  });
}
test("guard exceptions and timeout keep goal incomplete", async () => {
  const f = await completionFixture("disabled");
  let dispose = bind(f, () => {
    throw new Error("NON_SECRET_PRIVATE_ERROR");
  });
  await f.finish();
  assert.equal(f.control.getIdentity()?.status, "active");
  assert.doesNotMatch(JSON.stringify(f.result()), /NON_SECRET_PRIVATE_ERROR/);
  dispose();
  dispose = bind(f, () => new Promise(() => {}));
  try {
    await f.finish();
    assert.equal(f.control.getIdentity()?.status, "active");
    assert.match(JSON.stringify(f.result()), /time budget/);
  } finally {
    dispose();
  }
});
test("revocation during asynchronous checking is a refusal, not no-guard success", async () => {
  const f = await completionFixture("disabled");
  let dispose: () => void;
  dispose = bind(f, async () => {
    dispose();
    return { ok: true };
  });
  await f.finish();
  assert.equal(f.control.getIdentity()?.status, "active");
  assert.equal(f.result()?.terminate, false);
});
test("focus change during checking cannot complete either goal", async () => {
  const f = await completionFixture("disabled");
  const old = f.control.getIdentity()!.goalId;
  const dispose = bind(f, async () => {
    await f.session.prompt("/fixture-other-goal");
    return { ok: true };
  });
  try {
    await f.finish();
    assert.notEqual(f.control.getIdentity()?.goalId, old);
    assert.equal(f.control.getIdentity()?.status, "active");
    assert.equal(f.result()?.terminate, false);
  } finally {
    dispose();
  }
});

test("Escape bypass still runs the same commit guard (scripted component input, not live UI)", async () => {
  const f = await completionFixture("bypass");
  await f.driveDialog(["\x1b[A", "\r"]);
  const stages: string[] = [];
  const dispose = bind(f, (_i, c) => {
    stages.push(c.stage);
    return c.stage === "before-audit"
      ? { ok: true }
      : { ok: false, reason: "Human acceptance is stale" };
  });
  try {
    await f.finish();
    assert.deepEqual(stages, ["before-audit", "before-commit"]);
    assert.equal(f.control.getIdentity()?.status, "active");
    assert.equal(f.result()?.terminate, false);
  } finally {
    dispose();
  }
});

test("ordinary Escape bypass remains available without a guard (scripted component input)", async () => {
  const f = await completionFixture("bypass");
  await f.driveDialog(["\x1b[A", "\r"]);
  await f.finish();
  assert.equal(f.control.getIdentity()?.status, "complete");
  assert.match(JSON.stringify(f.result()), /bypassed/);
});

test("artifact changes during the auditor dependency invalidate a prior passing check", async () => {
  let artifact: string;
  const f = await completionFixture("approved", () =>
    fs.writeFileSync(artifact, "version two"),
  );
  artifact = path.join(f.root, "artifact.txt");
  fs.writeFileSync(artifact, "version one");
  const dispose = bind(f, () =>
    fs.readFileSync(artifact, "utf8") === "version one"
      ? { ok: true }
      : { ok: false, reason: "Artifact changed during audit" },
  );
  try {
    await f.finish();
    assert.equal(f.audits(), 1);
    assert.equal(f.control.getIdentity()?.status, "active");
    assert.match(JSON.stringify(f.result()), /Artifact changed during audit/);
  } finally {
    dispose();
  }
});

test("cold capability discovery does not resolve the goal rendering graph", () => {
  const entry = new URL(
    "../../extensions/goal-workflow-guard.ts",
    import.meta.url,
  ).href;
  const source = `import { registerHooks } from 'node:module';
    registerHooks({resolve(specifier, context, next) {
      if (specifier.endsWith('goal-format.ts')) throw new Error('Capability lookup imported goal rendering');
      return next(specifier, context);
    }});
    const peer = await import(${JSON.stringify(entry)});
    if (peer.GOAL_WORKFLOW_GUARD_VERSION !== 1 || typeof peer.registerGoalWorkflowGuard !== 'function') throw new Error('Missing v1 capability');
    console.log('capability-only');`;
  const output = execFileSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", source],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(output.trim(), "capability-only");
});

for (const mode of ["approved", "disabled", "legacy", "bypass"] as const) {
  test(`${mode}: only the native approved commit can notify a registered workflow of independent approval`, async () => {
    const f = await completionFixture(mode);
    if (mode === "bypass") await f.driveDialog(["\x1b[A", "\r"]);
    const approvals: string[] = [];
    const stages: string[] = [];
    const dispose = bind(f, (_identity, context) => {
      stages.push(context.stage);
      if (context.stage === "before-audit") {
        assert.equal(context.auditApproval, undefined);
        return { ok: true };
      }
      const proof = context.auditApproval;
      if (!proof) return { ok: false, reason: "Independent approval required" };
      assert.equal(proof.agent, "goal-auditor");
      assert.ok(Object.isFrozen(proof));
      return { ok: true, onCommitted() {
        assert.equal(f.control.getIdentity()?.status, "complete");
        approvals.push(proof.auditId);
      } };
    });
    try {
      await f.finish();
      assert.deepEqual(stages, ["before-audit", "before-commit"]);
      if (mode === "approved") {
        assert.equal(approvals.length, 1);
        assert.match(approvals[0]!, /^[0-9a-f-]{36}$/);
        assert.equal(f.result()?.terminate, true);
      } else {
        assert.deepEqual(approvals, []);
        assert.equal(f.control.getIdentity()?.status, "active");
        assert.match(JSON.stringify(f.result()), /Independent approval required/);
      }
    } finally {
      dispose();
    }
  });
}
