import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hasRecoverableProviderError } from "../extensions/fork-provider-error-recovery.ts";
import { DEFAULT_AUDITOR_DEFINITION, mergeAuditorDefinition } from "../extensions/goal-auditor-registration.ts";
import { effectiveSettingsReport, mutateSettingsLayer, goalLocalSettingsPath, invalidateGoalSettingsCache, loadSettingsSnapshot } from "../extensions/goal-settings.ts";

test("aliases, nested bindings and copy safety remain layer-aware", () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "goal-local-matrix-"));
	const global = path.join(cwd, "global.json");
	const project = path.join(cwd, "project.json");
	const local = goalLocalSettingsPath(cwd);
	const env = { PI_GOAL_GLOBAL_SETTINGS_FILE: global, PI_GOAL_SETTINGS_FILE: project };
	try {
		fs.mkdirSync(path.dirname(local), { recursive: true });
		fs.writeFileSync(global, JSON.stringify({ provider: "global-provider", model: "global-model", auditor: { checklistExtra: ["one"] } }));
		fs.writeFileSync(project, JSON.stringify({ model: "project-model", keybindings: { dashboard: { toggleExpand: "ctrl+a" } } }));
		fs.writeFileSync(local, JSON.stringify({ model: "legacy-local", auditor: { model: "nested-local" }, keybindings: { dashboard: { scrollDown: "ctrl+b" } }, commands: { "goal-pause": [] }, pauseOrder: "goal-first", subtaskDepth: 2 }));
		invalidateGoalSettingsCache();
		const a = loadSettingsSnapshot(cwd, env);
		assert.equal(a.value.auditor?.model, "nested-local");
		assert.equal(a.provenance.get("auditor.model")?.source, "local");
		assert.equal(a.value.auditor?.provider, "global-provider");
		assert.equal(a.provenance.get("keybindings.dashboard.toggleExpand")?.source, "project");
		assert.equal(a.provenance.get("keybindings.dashboard.scrollDown")?.source, "local");
		assert.deepEqual(a.value.commands?.["goal-pause"], []);
		assert.equal(a.provenance.get("commands.goal-pause")?.source, "local");
		assert.equal(a.value.pauseOrder, "goal-first");
		assert.equal(a.value.subtaskDepth, 2);
		a.value.auditor?.checklistExtra?.push("mutation");
		if (a.local.layer.auditor) a.local.layer.auditor.model = "tampered";
		assert.deepEqual(loadSettingsSnapshot(cwd, env).value.auditor?.checklistExtra, ["one"]);
		assert.equal(loadSettingsSnapshot(cwd, env).local.layer.auditor?.model, "nested-local");
	} finally { invalidateGoalSettingsCache(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

function withLayers(layers: unknown[], check: (cwd: string, env: NodeJS.ProcessEnv) => void) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "goal-additive-"));
	const files = [path.join(cwd, "global.json"), path.join(cwd, "shared.json"), goalLocalSettingsPath(cwd)];
	try {
		fs.mkdirSync(path.dirname(files[2]!), { recursive: true });
		layers.forEach((value, i) => fs.writeFileSync(files[i]!, JSON.stringify(value)));
		check(cwd, { PI_GOAL_GLOBAL_SETTINGS_FILE: files[0], PI_GOAL_SETTINGS_FILE: files[1] });
	} finally { invalidateGoalSettingsCache(); fs.rmSync(cwd, { recursive: true, force: true }); }
}

const additive = ["checklistExtra", "evidenceRequests", "defaultReads", "excludeTools"] as const;
const replacing = ["checklist", "tools", "mcpDirectTools", "extensions", "subagentOnlyExtensions", "skills", "skillPath"] as const;
function layer(items: unknown) {
	return {
		auditor: Object.fromEntries([...additive, ...replacing].map(key => [key, items])),
		networkRecovery: { recoverableErrors: items },
	};
}

test("only additive paths collect unique validated strings in source order", () => {
	for (const last of [[], ["CC", "BB"], [42], undefined]) {
		const layers = [layer(["AA", "AA"]), layer(["AA", "aa", "BB"])];
		if (last) layers.push(layer(last));
		withLayers(layers, (cwd, env) => {
			const { value, diagnostics } = loadSettingsSnapshot(cwd, env);
			const valid = last && last[0] !== 42;
			assert.equal(diagnostics.length > 0, last?.[0] === 42);
			const expected = ["AA", "aa", "BB", ...(valid && last.length ? ["CC"] : [])];
			for (const key of additive) assert.deepEqual(value.auditor?.[key], expected, key);
			assert.deepEqual(value.networkRecovery?.recoverableErrors, expected);
			for (const key of replacing) assert.deepEqual(value.auditor?.[key], valid ? last : ["AA", "aa", "BB"], key);
		});
	}
});

test("limits apply before combining layers", () => {
	const lists = ["global", "project", "local"].map(prefix => Array.from({ length: 20 }, (_, i) => `${prefix}-${i}`));
	withLayers(lists.map(layer), (cwd, env) => {
		const { value } = loadSettingsSnapshot(cwd, env);
		for (const key of additive) assert.deepEqual(value.auditor?.[key], lists.flat());
		assert.deepEqual(value.networkRecovery?.recoverableErrors, lists.flat());
	});
});

test("merged lists reach recovery and tool filtering without granting tools", () => {
	withLayers(["read", "grep", "ls"].map(tool => ({ auditor: { excludeTools: [tool], defaultReads: [tool] }, networkRecovery: { recoverableErrors: [tool] } })), (cwd, env) => {
		const { value } = loadSettingsSnapshot(cwd, env);
		const definition = mergeAuditorDefinition(DEFAULT_AUDITOR_DEFINITION, value.auditor);
		assert.deepEqual(definition.defaultReads, ["read", "grep", "ls"]);
		assert.deepEqual(definition.tools, DEFAULT_AUDITOR_DEFINITION.tools?.filter(t => !["read", "grep", "ls"].includes(t)));
		const matches = (errorMessage: string) => hasRecoverableProviderError(cwd, [{ role: "assistant", stopReason: "error", errorMessage }], () => value.networkRecovery!.recoverableErrors!);
		assert.equal(matches("custom READ failure"), true);
		assert.equal(matches("custom READ insufficient_quota"), false);
	});
});

test("reports only contributing layers and edits never materialize inherited lists", () => {
	const files = ["private-first", "private-second", "private-second"].map((item, i) => ({
		auditor: { checklistExtra: [item], defaultReads: [item], evidenceRequests: [item], excludeTools: i === 2 ? [] : [item] },
		networkRecovery: { recoverableErrors: [`error-${i}`] },
	}));
	withLayers(files, (cwd, env) => {
		const snapshot = loadSettingsSnapshot(cwd, env);
		snapshot.value.auditor?.checklistExtra?.push("tamper");
		assert.deepEqual(loadSettingsSnapshot(cwd, env).value.auditor?.checklistExtra, ["private-first", "private-second"]);
		const report = effectiveSettingsReport(cwd, env);
		assert.equal(report.filter(line => line.includes("2 item(s) (global + project)")).length, 4);
		assert.doesNotMatch(report.join("\n"), /private-first|private-second/);
		assert.ok(report.some(line => line.includes("error-0, error-1, error-2 (global + project + local)")));
		mutateSettingsLayer({ cwd, env, scope: "local", mutation: { op: "set", path: ["auditor", "model"], value: "personal" } });
		const local = JSON.parse(fs.readFileSync(goalLocalSettingsPath(cwd), "utf8"));
		assert.deepEqual(local.auditor, { ...files[2]!.auditor, model: "personal" });
		assert.deepEqual(local.networkRecovery, files[2]!.networkRecovery);
	});
});
