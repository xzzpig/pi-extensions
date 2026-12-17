import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { runGoalCompletionFlow } from "../../extensions/fork-completion-flow.ts";
import { appendGoalEvent } from "../../extensions/goal-ledger.ts";
import { createGoal } from "../../extensions/goal-record.ts";
import { loadSettingsSnapshot } from "../../extensions/goal-settings.ts";
import type { GoalCore } from "../../extensions/goal-state.ts";
import installGoal from "../support/eager-goal-extension.ts";
import {
  readActiveGoalPoolView,
  writeActiveGoalFile,
} from "../../extensions/storage/goal-files.ts";
import { goalStorageContext } from "../../extensions/storage/goal-root.ts";

const objective = "Audit rejection layout fixture";
const marker = "AUDIT-REJECTION-FIXTURE-SESSION";

function verifyIsolation(): string {
  const cwd = process.cwd();
  if (
    !/^\/tmp\/pi-e2e-audit-rejection-[a-zA-Z0-9-]+$/.test(cwd) ||
    realpathSync(cwd) !== cwd
  )
    throw new Error(
      "Audit rejection fixture requires its own isolated working directory",
    );
  const expected = {
    PI_CODING_AGENT_DIR: join(cwd, "agent"),
    PI_GOAL_ROOT: join(cwd, "goals"),
    PI_GOAL_GLOBAL_SETTINGS_FILE: join(cwd, "goal-global.json"),
    PI_GOAL_SETTINGS_FILE: join(cwd, "goal-project.json"),
  };
  for (const [key, file] of Object.entries(expected)) {
    if (process.env[key] !== file || realpathSync(file) !== file)
      throw new Error(`Unsafe fixture path for ${key}`);
  }
  const isolatedDirectories = [
    expected.PI_CODING_AGENT_DIR,
    expected.PI_GOAL_ROOT,
    join(cwd, "sessions"),
  ];
  if (
    isolatedDirectories.some(
      (dir) => realpathSync(dir) !== dir || !lstatSync(dir).isDirectory(),
    )
  )
    throw new Error("Expected private fixture directories");
  const local = join(cwd, ".pi", "pi-goal-x-settings.local.json");
  if (
    existsSync(dirname(local)) &&
    realpathSync(dirname(local)) !== dirname(local)
  )
    throw new Error("Unsafe fixture local settings directory");
  if (existsSync(local) && realpathSync(local) !== local)
    throw new Error("Unsafe fixture local settings file");
  const settings = loadSettingsSnapshot(cwd);
  if (
    settings.global.path !== expected.PI_GOAL_GLOBAL_SETTINGS_FILE ||
    settings.project.path !== expected.PI_GOAL_SETTINGS_FILE ||
    settings.value.goalsRoot !== expected.PI_GOAL_ROOT ||
    settings.value.disableTasks !== false ||
    settings.value.auditor?.disabled !== false
  )
    throw new Error(
      "Fixture requires isolated storage and both tasks and auditor enabled",
    );
  return cwd;
}

export default function (pi: ExtensionAPI): void {
  const cwd = verifyIsolation();
  let attempt = 0;
  installGoal(pi, {
    runCompletionAuditor: async ({ onProgress, signal }) => {
      const ordinal = ++attempt;
      onProgress?.({
        attemptId: `fixture-checklist-${ordinal}`,
        phase: "running",
        elapsedMs: 0,
        recentOutput: [],
        checks: [
          {
            id: "fixture-check",
            source: "extra",
            state: "running",
            label: `Check saved evidence ${ordinal}`,
          },
        ],
      });
      await setTimeout(4000, undefined, { signal });
      return {
        approved: false,
        disapproved: true,
        output:
          "Audit report preface: evidence is incomplete.\n\nFindings:\n- [BLOCKER] Missing recorded SDK trace\n- [ADVISORY] Optional cosmetic note\n- [SCOPE_QUESTION] Which fixture baseline is authoritative?",
        model: "deterministic-fixture",
      };
    },
  });
  const core = (pi as ExtensionAPI & { _goalCore: GoalCore })._goalCore;
  const sessionEvidence = join(cwd, "fixture-sessions.jsonl");
  let createdSession = false;
  const checkedSessionFile = (file: string | undefined): string => {
    if (
      !file ||
      dirname(file) !== join(cwd, "sessions") ||
      realpathSync(file) !== file
    )
      throw new Error(
        "Expected a saved session inside the isolated sessions directory",
      );
    return file;
  };
  pi.on("session_start", (_event, ctx) => {
    if (ctx.cwd !== cwd) throw new Error("Fixture cwd changed");
    const storage = goalStorageContext(ctx);
    const existing = [...readActiveGoalPoolView(storage).values()];
    if (existing.length) {
      if (existing.length !== 1 || existing[0]!.objective !== objective)
        throw new Error("Unexpected goals in isolated fixture store");
      return;
    }
    const goal = createGoal({
      objective,
      autoContinue: false,
      sisyphus: false,
    });
    const at = new Date().toISOString();
    goal.taskList = {
      tasks: [
        {
          id: "trace",
          title: "Collect runtime trace",
          status: "complete",
          completedAt: at,
        },
        {
          id: "docs",
          title: "Optional documentation",
          status: "skipped",
          skippedAt: at,
          skipReason: "Fixture",
        },
      ],
      blockCompletion: true,
      proposedAt: at,
    };
    writeActiveGoalFile(storage, goal);
    if (
      !appendGoalEvent(storage, {
        type: "goal_created",
        goalId: goal.id,
        objective,
        sisyphus: false,
        autoContinue: false,
        at,
      }).ok
    )
      throw new Error("Unable to seed isolated goal ledger");
  });
  pi.registerCommand("audit-fixture-session", {
    description: "Persist a synthetic Pi conversation without starting a turn",
    handler: async (_args, ctx) => {
      if (createdSession || existsSync(sessionEvidence))
        throw new Error("Fixture session already initialized");
      createdSession = true;
      await ctx.newSession({
        setup: async (manager) => {
          manager.appendMessage({
            role: "user",
            content: [{ type: "text", text: marker }],
            timestamp: Date.now(),
          });
          const file = checkedSessionFile(manager.getSessionFile());
          appendFileSync(
            sessionEvidence,
            `${JSON.stringify({ id: manager.getSessionId(), file })}\n`,
            { flag: "wx" },
          );
        },
      });
    },
  });
  pi.registerCommand("audit-fixture-session-info", {
    description: "Report the loaded isolated session identity",
    handler: async (_args, ctx) => {
      const id = ctx.sessionManager.getSessionId();
      const file = checkedSessionFile(ctx.sessionManager.getSessionFile());
      ctx.ui.notify(`Fixture Pi session: ${id} ${file}`, "info");
    },
  });
  pi.registerCommand("audit-fixture-run", {
    description:
      "Run a deterministic rejection through the native completion flow",
    handler: async (_args, ctx) => {
      const result = await runGoalCompletionFlow(core, ctx);
      const text = result.content.find((item) => item.type === "text")?.text;
      if (!text?.includes("Goal audit rejected."))
        throw new Error(text ?? "Fixture did not reach the completion audit");
    },
  });
}
