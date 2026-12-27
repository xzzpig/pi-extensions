import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildAuditChecklist, initialAuditChecks } from "../extensions/fork-audit-checklist.ts";
import { goalLocalSettingsPath, invalidateGoalSettingsCache } from "../extensions/goal-settings.ts";
import { clearGoalAuditorOverride, loadGoalSettingsWithAuditorOverride, setGoalAuditorOverride } from "../extensions/goal-auditor-override.ts";
import { resolveAuditorDelegationOverrides, resolveAuditorTerminalTimeoutMs } from "../extensions/goal-auditor-delegation.ts";
import { buildGoalAuditorPrompt } from "../extensions/goal-auditor.ts";
import { createGoal } from "../extensions/goal-record.ts";
import { DEFAULT_AUDITOR_DEFINITION, mergeAuditorDefinition } from "../extensions/goal-auditor-registration.ts";

test("auditor request composes local model, shared checklist, global settings and per-goal override", () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "goal-local-audit-"));
	const global = path.join(cwd, "global.json"), project = path.join(cwd, "project.json"), local = goalLocalSettingsPath(cwd);
	const env = { PI_GOAL_GLOBAL_SETTINGS_FILE: global, PI_GOAL_SETTINGS_FILE: project };
	const goal = createGoal({ objective: "Verify example", autoContinue: true, sisyphus: false });
	try {
		fs.mkdirSync(path.dirname(local), { recursive: true });
		fs.writeFileSync(global, JSON.stringify({ auditor: { timeoutMs: 123456, thinkingLevel: "high" } }));
		fs.writeFileSync(project, JSON.stringify({ auditor: { checklistExtra: ["shared-evidence-check"] } }));
		fs.writeFileSync(local, JSON.stringify({ auditor: { provider: "provider", model: "model", systemPromptExtra: "definition-one" } }));
		invalidateGoalSettingsCache();
		let settings = loadGoalSettingsWithAuditorOverride(cwd, goal.id, env);
		assert.equal(resolveAuditorDelegationOverrides(settings).model, "provider/model");
		assert.equal(resolveAuditorTerminalTimeoutMs(settings), 123456);
		assert.match(buildGoalAuditorPrompt({ goal, detailedSummary: "done", settings }), /shared-evidence-check/);
		const registered = mergeAuditorDefinition(DEFAULT_AUDITOR_DEFINITION, settings.auditor);
		fs.writeFileSync(local, JSON.stringify({ auditor: { provider: "provider", model: "new-model", systemPromptExtra: "definition-two" } }));
		invalidateGoalSettingsCache();
		const updated = loadGoalSettingsWithAuditorOverride(cwd, goal.id, env);
		assert.equal(resolveAuditorDelegationOverrides(updated).model, "provider/new-model");
		assert.match(registered.systemPrompt ?? "", /definition-one/);
		assert.doesNotMatch(registered.systemPrompt ?? "", /definition-two/);
		assert.match(mergeAuditorDefinition(DEFAULT_AUDITOR_DEFINITION, updated.auditor).systemPrompt ?? "", /definition-two/);
		setGoalAuditorOverride(goal.id, { model: "override" });
		settings = loadGoalSettingsWithAuditorOverride(cwd, goal.id, env);
		assert.equal(resolveAuditorDelegationOverrides(settings).model, "provider/override");
		assert.match(buildGoalAuditorPrompt({ goal, detailedSummary: "done", settings }), /shared-evidence-check/);
	} finally { clearGoalAuditorOverride(goal.id); invalidateGoalSettingsCache(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("OPSX final review shares ordered extras with Dashboard without accumulating on retry", () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "goal-opsx-"));
	const env = { PI_GOAL_GLOBAL_SETTINGS_FILE: path.join(cwd, "global.json"), PI_GOAL_SETTINGS_FILE: path.join(cwd, "project.json") };
	const goal = createGoal({ objective: "Review change", autoContinue: true, sisyphus: false });
	// Mirror the final-gate payload without depending on the OPSX package.
	const checks = [
		"Plan conformance: every task and requirement in tasks.md/design is verifiably satisfied or reported as a finding.",
		"Code quality: the change is coherent, follows project conventions, and has no obvious defects.",
		"Verification evidence: every claim is backed by real, reproducible command output.",
		"Scope fidelity: every changed file belongs to the plan; unrequested changes are findings.",
	];
	const instructions = "Review OpenSpec change sample at reviewed revision abc. Use the actual Goal-X execution window, not unrelated prior dirt.";
	try {
		fs.mkdirSync(path.dirname(goalLocalSettingsPath(cwd)), { recursive: true });
		fs.writeFileSync(env.PI_GOAL_GLOBAL_SETTINGS_FILE, JSON.stringify({ auditor: { checklist: ["main"], checklistExtra: ["first"], instructions: "user-only" } }));
		fs.writeFileSync(env.PI_GOAL_SETTINGS_FILE, JSON.stringify({ auditor: { checklistExtra: ["first", "shared"] } }));
		fs.writeFileSync(goalLocalSettingsPath(cwd), JSON.stringify({ auditor: { checklistExtra: ["local", checks[0]] } }));
		setGoalAuditorOverride(goal.id, { agent: "opsx-reviewer", checklistExtra: checks, instructions });
		for (const id of [goal.id, goal.id, "ordinary"]) {
			const settings = loadGoalSettingsWithAuditorOverride(cwd, id, env);
			const checklist = buildAuditChecklist({ goal, settings });
			const dashboard = initialAuditChecks(checklist);
			const prompt = buildGoalAuditorPrompt({ goal, settings, checklist, detailedSummary: "done" });
			const ordinary = id === "ordinary";
			assert.equal(settings.auditor?.agent, ordinary ? "goal-auditor" : "opsx-reviewer");
			assert.equal(prompt.includes(instructions), !ordinary);
			assert.equal(prompt.includes("user-only"), ordinary);
			assert.deepEqual(dashboard.map(item => item.label), ["main", "first", "shared", "local", ...(ordinary ? checks.slice(0, 1) : checks)]);
			assert.deepEqual(prompt.split("\n").filter(line => line.includes("[checkId=")).map(line => line.replace(/^\d+\. /, "")), dashboard.map(item => `${item.label} [checkId=${item.id}]`));
		}
	} finally { clearGoalAuditorOverride(goal.id); invalidateGoalSettingsCache(); fs.rmSync(cwd, { recursive: true, force: true }); }
});
