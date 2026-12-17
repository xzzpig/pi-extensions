import assert from "node:assert/strict";
import test from "node:test";
import { AUDITOR_SCOPE_GUIDANCE, AUDIT_SCOPE_EXECUTOR_GUIDANCE, AUDIT_FEEDBACK_REFERENCE, AUDIT_REPORT_POINTER, auditRejectionReference, priorAuditExcerpt } from "../extensions/fork-audit-scope.ts";
import { buildGoalAuditorPrompt, parseGoalAuditorStructuredResult } from "../extensions/goal-auditor.ts";
import { DEFAULT_AUDITOR_DEFINITION } from "../extensions/goal-auditor-registration.ts";
import { appendGoalEvents } from "../extensions/goal-ledger.ts";
import { projectGoalModelLedgerEvents } from "../extensions/goal-model-view.ts";
import { goalPrompt } from "../extensions/prompts/goal-prompts.ts";
import { goalStateSnapshotPrompt, MAX_STATE_SNAPSHOT_CHARS } from "../extensions/prompts/fork-model-view-prompts.ts";
import { projectTweakCandidate } from "../extensions/goal-tweak-projection.ts";
import { stabilizationHarness } from "./stabilization-utils.ts";
import type { GoalRecord } from "../extensions/goal-record.ts";

const goal: GoalRecord = {
  id: "shortcut-fixture", objective: "Restore Esc after the dialog closes.",
  verificationContract: "Verify in a real TUI.", status: "active", autoContinue: true,
  usage: { tokensUsed: 0, activeSeconds: 0 }, sisyphus: false,
  createdAt: "2026-05-12T00:00:00.000Z", updatedAt: "2026-05-12T00:00:00.000Z",
};

test("task and default profile share evidence, scope and verdict guidance", () => {
  const task = buildGoalAuditorPrompt({ goal, detailedSummary: "Shortcut fixture", settings: {
    auditor: { checklistExtra: ["Cover all shortcuts in adjacent views."] },
  } });
  assert.ok(task.includes(AUDITOR_SCOPE_GUIDANCE));
  assert.ok(DEFAULT_AUDITOR_DEFINITION.systemPrompt?.includes(AUDITOR_SCOPE_GUIDANCE));
  assert.match(task, /Verify in a real TUI/);
  assert.match(task, /Cover all shortcuts in adjacent views/);
  assert.match(task, /checklist.*do not add acceptance requirements/);
  assert.match(task, /\[BLOCKER\].*missing agreed TUI check can block; extra test coverage outside the goal cannot/);
  assert.match(task, /\[ADVISORY\].*does not affect.*use approved/);
  assert.match(task, /\[SCOPE_QUESTION\].*prevents deciding.*use disapproved/);
  assert.match(task, /findings: string\[\]/);
});

test("labels are guidance, not a new condition on old verdicts", () => {
  for (const verdict of ["approved", "disapproved"] as const) {
    const legacy = { verdict, report: "Original explanation", findings: ["Unlabelled issue"] };
    assert.deepEqual(parseGoalAuditorStructuredResult(legacy), { value: legacy });
  }
});

test("model-facing mixed rejection retains the report but does not authorize its fixes", async () => {
  const report = "[BLOCKER] Esc fails after closing the dialog, confirmed by the agreed TUI check.\n[BLOCKER] Rewrite the keyboard dispatcher.\n[SCOPE_QUESTION] Should Esc also work inside the dialog?";
  const h = stabilizationHarness(async () => ({ approved: false, disapproved: true, output: report, model: "fixture" }));
  try {
    await h.start();
    const result = await h.call("update_goal", { status: "complete" });
    const feedback = result.content[0].text;
    assert.ok(goalPrompt(goal).includes(AUDIT_SCOPE_EXECUTOR_GUIDANCE));
    assert.ok(feedback.includes(report));
    assert.match(feedback, /Labels are auditor claims/);
    assert.match(feedback, /ask the user separately answerable questions/);
    assert.match(feedback, /Do not choose an interpretation/);
    assert.match(feedback, /Auto-confirm, no UI and ordinary continuation are not consent/);
    assert.match(feedback, /before separate task or file edits/);
    assert.match(feedback, /priority over generic continuation/);
    assert.equal(h.core.state.goal?.status, "active", "feedback does not mutate lifecycle");
    const audit = h.ledger().findLast(event => event.type === "audit_result");
    assert.equal(audit?.report, report);
  } finally { await h.cleanup(); }
});

test("lossless history pagination labels every display page and preserves cursor semantics", async () => {
  const h = stabilizationHarness();
  try {
    await h.start();
    const goalId = h.goal.id;
    const at = "2026-12-09T00:00:00.000Z";
    const report = "Unlabelled legacy report. " + "Details 🔎 ".repeat(1000);
    assert.ok(appendGoalEvents({ cwd: h.cwd }, [{ type: "audit_result", goalId, verdict: "disapproved", report, at }]).ok);
    const expected = projectGoalModelLedgerEvents(h.ledger(), undefined)
      .filter(event => typeof event === "object" && event !== null && "goalId" in event && event.goalId === goalId).map(event => JSON.stringify(event)).join("\n");
    const contents: string[] = [];
    let cursor: string | undefined;
    let firstCursor: string | undefined;
    do {
      const result = await h.call("get_goal", { section: "history", cursor });
      assert.ok(result.content[0].text.startsWith(AUDIT_FEEDBACK_REFERENCE));
      const page = result.details.page;
      assert.equal(page.totalChars, expected.length);
      assert.ok(!page.content.includes(AUDIT_FEEDBACK_REFERENCE));
      contents.push(page.content);
      cursor = page.nextCursor;
      firstCursor ??= cursor;
    } while (cursor);
    assert.ok(contents.length > 2);
    assert.equal(contents.join(""), expected);
    assert.ok(appendGoalEvents({ cwd: h.cwd }, [{ type: "audit_started", goalId, at }]).ok);
    const stale = await h.call("get_goal", { section: "history", cursor: firstCursor });
    assert.match(stale.content[0].text, /Invalid or stale cursor/);
  } finally { await h.cleanup(); }
});

test("over-cap snapshots preserve the audit reference without printing part of a finding", () => {
  const longFinding = "[BLOCKER] Oversize finding " + "x".repeat(5000);
  const snapshot = goalStateSnapshotPrompt(goal, undefined, {
    foldedNotes: ["Long steering note ".repeat(450)], auditFeedback: auditRejectionReference(longFinding),
  });
  assert.ok(snapshot.length <= MAX_STATE_SNAPSHOT_CHARS);
  assert.ok(snapshot.includes(AUDIT_FEEDBACK_REFERENCE));
  assert.ok(snapshot.includes(AUDIT_REPORT_POINTER));
  assert.doesNotMatch(snapshot, /Oversize finding/);
});

for (const status of ["active", "paused", "budget_limited", "blocked", "complete"] as const) {
  test(`audit preserves ${status} completion admission and status`, async () => {
    const admitsCompletion = status === "active" || status === "paused" || status === "budget_limited";
    for (const error of [undefined, "Auditor unavailable"] as const) {
      let calls = 0;
      const h = stabilizationHarness(async () => {
        calls++;
        return { approved: false, disapproved: true, output: "No supporting evidence", error };
      });
      try {
        await h.start();
        h.core.state.goal!.status = status;
        if (status === "budget_limited") {
          h.core.state.goal!.tokenBudget = 20;
          h.core.state.goal!.usage.tokensUsed = 20;
        }
        h.core.goalService.persist(h.ctx);
        await h.call("update_goal", { status: "complete" });
        assert.equal(calls, admitsCompletion ? 1 : 0);
        assert.equal(h.core.state.goal?.status, status);
        assert.equal(h.ledger().some(event => event.type === "goal_completed" || event.type === "goal_archived"), false);
        assert.equal(h.ledger().findLast(event => event.type === "audit_result")?.verdict,
          admitsCompletion ? (error ? "error" : "disapproved") : undefined);
      } finally { await h.cleanup(); }
    }
  });
}


test("omitting a standalone verification contract cannot silently remove it", () => {
  const { candidate } = projectTweakCandidate(goal, { objective: goal.objective, auditorEnabled: true }, {
    disableContracts: false, now: goal.updatedAt, schedulerGeneration: "fixture",
  });
  assert.equal(candidate.verificationContract, goal.verificationContract);
  assert.match(AUDIT_SCOPE_EXECUTOR_GUIDANCE, /Explain any adjustment the existing flow cannot express; do not implement it/);
});


test("oversized multiline findings never lose their evidence or appear without labels", () => {
  const report = "Audit summary\nFindings:\n- [BLOCKER] The test failed.\n" + "evidence ".repeat(100) + "\nQualification: failure only occurred in the unrelated fixture.";
  for (const feedback of [auditRejectionReference(report), priorAuditExcerpt(report)]) {
    assert.doesNotMatch(feedback, /The test failed|Qualification|\[BLOCKER\]/);
    assert.match(feedback, /full (?:recorded )?report/i);
  }
});

test("final paused snapshot and lifecycle forbid the active-only adjustment route", () => {
  const paused: GoalRecord = { ...goal, status: "paused", autoContinue: false };
  const snapshot = goalStateSnapshotPrompt(paused, undefined, {
    auditFeedback: auditRejectionReference("[SCOPE_QUESTION] Ask about dialog-open Escape."),
  });
  for (const prompt of [snapshot, goalPrompt(paused)]) {
    assert.match(prompt, /user to initiate via \/goal-tweak/);
    assert.match(prompt, /guided draft is active, use propose_goal_draft without the tweak parameter/);
    assert.doesNotMatch(prompt, /with tweak=\{|Do not ask the user to run \/goal-tweak|Continue this goal's work now/);
  }
  assert.match(AUDIT_SCOPE_EXECUTOR_GUIDANCE, /priority over generic continuation and blocker escalation/);
});

test("audit instructions follow loaded aliases and never rewrite the auditor's report", async () => {
  const report = "Legacy note mentions /goal-tweak and /goal-resume verbatim.";
  const h = stabilizationHarness(async () => ({ approved: false, disapproved: true, output: report }));
  try {
    await h.start();
    const commands = { "goal-tweak": ["scope-edit"], "goal-resume": ["scope-continue"] };
    h.core.loadedCommands = commands;
    const result = await h.call("update_goal", { status: "complete" });
    assert.match(result.content[0].text, /run \/scope-edit/);
    assert.match(result.content[0].text, /Use \/scope-continue afterward/);
    assert.ok(result.content[0].text.includes(report));
    const paused = { ...goal, status: "paused" as const, autoContinue: false };
    const snapshot = goalStateSnapshotPrompt(paused, { commands });
    assert.match(snapshot, /via \/scope-edit/);
    assert.match(snapshot, /with \/scope-continue/);
    assert.doesNotMatch(snapshot, /\/goal-tweak|\/goal-resume/);
    const disabled = goalStateSnapshotPrompt(paused, { commands: { "goal-tweak": [], "goal-resume": [] } });
    assert.match(disabled, /\/goal-settings controls/);
    assert.doesNotMatch(disabled, /\/goal-tweak|\/goal-resume/);
  } finally { await h.cleanup(); }
});
