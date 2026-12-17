import { GoalService } from "./goal-service.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { deleteChangeBaseline } from "./goal-change-baseline.ts";
import {
  createGoal,
  normalizeGoalRecord,
  nowIso,
  type GoalRecord,
} from "./goal-record.ts";
import { loadGoalSettings } from "./goal-settings.ts";
import type { GoalCore } from "./goal-state.ts";
import { prepareSuccessorBaseline } from "./goal-successor-baseline.ts";
import {
  renderConfirmationTasks,
  showTaskConfirmation,
} from "./goal-task-confirmation.ts";
import {
  convertFlatTasks,
  countTasks,
  type FlatTaskInput,
} from "./goal-task-tools.ts";
import type { GoalWorkflowIdentity } from "./goal-workflow-control.ts";
import {
  ARCHIVED_GOALS_DIR,
  GOALS_DIR,
  invalidateGoalPoolCache,
  parseGoalFile,
  readActiveGoalPoolView,
  resolveGoalPath,
} from "./storage/goal-files.ts";
import { activePathForGoal } from "./storage/goal-paths.ts";
import { acquireGoalLock } from "./storage/goal-lock.ts";

type SuccessorSource =
  | { readonly recover?: false; readonly source: GoalWorkflowIdentity }
  | {
      readonly recover: true;
      readonly source: Pick<GoalWorkflowIdentity, "sessionId" | "goalId">;
    };

export type GoalWorkflowSuccessorRequest = SuccessorSource & {
  readonly version: 1;
  readonly handoffId: string;
  readonly objective: string;
  readonly tasks: readonly FlatTaskInput[];
  /** Recheck the caller's reviewed revision, lease and paused ownership. */
  assertCurrent(): void;
  /** Persist the domain binding while the successor is still hidden. */
  bindPrepared(goalId: string): void;
};

function successorId(sourceId: string, handoffId: string) {
  return `successor-${createHash("sha256")
    .update(JSON.stringify([sourceId, handoffId]))
    .digest("hex")}`;
}

function progressPaths(
  ctx: ExtensionContext,
  sourceId: string,
  nextId: string,
) {
  const archive = `${ARCHIVED_GOALS_DIR}/goal_${sourceId}_${nextId}.md`;
  const hidden = `${GOALS_DIR}/.workflow-${nextId}.md`;
  const published = `${GOALS_DIR}/active_goal_${nextId}.md`;
  return {
    archive,
    hidden,
    archiveFile: resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, archive),
    hiddenFile: resolveGoalPath(ctx, GOALS_DIR, hidden),
    publishedFile: resolveGoalPath(ctx, GOALS_DIR, published),
  };
}

function syncFile(file: string) {
  const fd = fs.openSync(file, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function confirmDurable(file: string) {
  syncFile(file);
  syncFile(path.dirname(file));
}

function buildDraft(
  ctx: ExtensionContext,
  source: GoalRecord,
  input: GoalWorkflowSuccessorRequest,
) {
  const settings = loadGoalSettings(ctx.cwd);
  const objective = input.objective.trim();
  if (
    !objective ||
    Buffer.byteLength(objective) > 4 * 1024 * 1024 ||
    (settings.objectiveMaxChars &&
      objective.length > settings.objectiveMaxChars) ||
    settings.disableTasks ||
    settings.maxAutonomousRuns === 0 ||
    !input.tasks.length
  )
    throw new Error(
      "The successor's objective, tasks or execution are not allowed by the native settings.",
    );
  const converted = convertFlatTasks(
    input.tasks.map((task) => ({ ...task })),
    {
      maxSubtaskDepth: settings.subtaskDepth,
    },
  );
  if (!converted.ok) throw new Error(converted.message);
  const id = successorId(source.id, input.handoffId);
  const goal = createGoal({
    objective,
    autoContinue: false,
    sisyphus: source.sisyphus,
  });
  return {
    ...goal,
    id,
    activePath: `${GOALS_DIR}/active_goal_${id}.md`,
    status: "paused" as const,
    taskList: {
      tasks: converted.tasks,
      blockCompletion: true,
      proposedAt: goal.createdAt,
    },
  };
}

async function confirmDraft(
  core: GoalCore,
  ctx: ExtensionContext,
  draft: ReturnType<typeof buildDraft>,
) {
  core.state.enterModal();
  try {
    const confirmation = await showTaskConfirmation(
      ctx,
      [
        "Prepare a new goal using the original execution window. The old goal will be archived without rollback.",
        draft.objective,
        ...renderConfirmationTasks(draft.taskList.tasks, 0),
      ].join("\n"),
      true,
    );
    if (confirmation.decision !== "confirm")
      throw new Error("The successor was not confirmed.");
  } finally {
    core.state.exitModal();
  }
}

function assertSameDraft(
  draft: ReturnType<typeof buildDraft>,
  stored: GoalRecord,
): void {
  if (
    stored.id !== draft.id ||
    stored.activePath !== draft.activePath ||
    stored.status !== "paused" ||
    stored.autoContinue ||
    stored.objective !== draft.objective ||
    !stored.taskList?.blockCompletion ||
    !isDeepStrictEqual(
      stored.taskList.tasks,
      normalizeGoalRecord(draft)?.taskList?.tasks,
    )
  )
    throw new Error(
      "A different successor is already prepared for this handoff.",
    );
}

function confirmSourceRetirement(archiveFile: string, activeFile: string) {
  confirmDurable(archiveFile);
  syncFile(path.dirname(activeFile));
}

function retireSource(
  core: GoalCore,
  ctx: ExtensionContext,
  source: GoalRecord,
  successorId: string,
): void {
  if (!source.activePath)
    throw new Error("The original goal has no native active file.");
  const activeFile = resolveGoalPath(ctx, GOALS_DIR, source.activePath);
  const { archive: archivePath, archiveFile } = progressPaths(
    ctx,
    source.id,
    successorId,
  );
  const outcome = core.goalService.apply(ctx, {
    expectedGoalId: source.id,
    focusToken: core.state.focusToken(source.id),
    reconcile: false,
    archive: true,
    commitFocused: false,
    mutate: (goal) => ({
      ...goal,
      status: "paused",
      autoContinue: false,
      stopReason: "user",
      archivedPath: archivePath,
    }),
    ledger: (written) => [
      {
        type: "goal_archived",
        goalId: source.id,
        archivePath,
        at: written.updatedAt,
      },
    ],
  });
  const archived = parseGoalFile(archiveFile);
  if (
    !outcome.ok ||
    archived?.id !== source.id ||
    archived.status !== "paused" ||
    fs.existsSync(activeFile)
  )
    throw new Error(
      "The original goal's archival was not confirmed; the successor is not active.",
    );
  try {
    confirmSourceRetirement(archiveFile, activeFile);
    deleteChangeBaseline(ctx, source.id);
  } finally {
    // Native archival already removed the active file. Do not keep stale focus
    // on a source that can now only be recovered as archived history.
    core.focus.removeFocused(ctx, "cleared");
  }
}

type CurrentIdentity = () => GoalWorkflowIdentity | undefined;

function publishGoal(
  core: GoalCore,
  ctx: ExtensionContext,
  goal: GoalRecord,
  current: CurrentIdentity,
  existing: boolean,
) {
  if (existing) {
    if (current()?.goalId !== goal.id) {
      core.state.goalsById.set(goal.id, goal);
      core.focus.setFocus(goal.id, ctx, "selected");
    }
  } else {
    core.goalService.create(ctx, {
      goal,
      ledger: [
        {
          type: "goal_created",
          goalId: goal.id,
          objective: goal.objective,
          sisyphus: goal.sisyphus,
          autoContinue: false,
          at: goal.createdAt,
        },
        {
          type: "task_list_set",
          goalId: goal.id,
          taskCount: countTasks(goal.taskList?.tasks),
          blockCompletion: true,
          at: nowIso(),
        },
      ],
    });
    if (!goal.activePath)
      throw new Error("The successor has no native active file.");
    confirmDurable(resolveGoalPath(ctx, GOALS_DIR, goal.activePath));
    core.focus.appendEntry(goal.id, "created");
  }
  const focused = current();
  if (
    focused?.goalId !== goal.id ||
    focused.status !== "paused" ||
    core.goalService.isTurnBuffered()
  )
    throw new Error("The paused successor could not be confirmed.");

  core.updateUI(ctx);
  return focused;
}

function requireArchivedSource(
  ctx: ExtensionContext,
  sourceId: string,
  nextId: string,
): GoalRecord {
  const { archiveFile } = progressPaths(ctx, sourceId, nextId);
  const archived = parseGoalFile(archiveFile);
  invalidateGoalPoolCache();
  if (
    archived?.id !== sourceId ||
    archived.status !== "paused" ||
    archived.autoContinue ||
    readActiveGoalPoolView(ctx).has(sourceId)
  )
    throw new Error("The original goal's archival was not confirmed.");
  // Read the exact native names as well: unreadable active files must not
  // become evidence that the source was removed from the native pool.
  const activePaths = [
    activePathForGoal(ctx, { ...archived, activePath: undefined }),
    `${GOALS_DIR}/active_goal_${sourceId}.md`,
  ];
  if (
    activePaths.some((file) =>
      fs.existsSync(resolveGoalPath(ctx, GOALS_DIR, file)),
    )
  )
    throw new Error("The original goal's active file has not been retired.");
  return archived;
}

async function recoverAfterArchive(
  core: GoalCore,
  ctx: ExtensionContext,
  input: GoalWorkflowSuccessorRequest,
  current: CurrentIdentity,
  assertContext: () => void,
) {
  const sourceId = input.source.goalId;
  const nextId = successorId(sourceId, input.handoffId);
  const archived = requireArchivedSource(ctx, sourceId, nextId);
  const baseline = await prepareSuccessorBaseline(ctx, nextId);
  const draft = buildDraft(ctx, archived, input);
  const lock = acquireGoalLock(ctx, nextId);
  try {
    assertContext();
    if (current() && current()?.goalId !== nextId)
      throw new Error(
        "Focus the prepared successor or clear unrelated focus before retrying.",
      );
    const source = requireArchivedSource(ctx, sourceId, nextId);
    const { archiveFile, hiddenFile, publishedFile } = progressPaths(ctx, sourceId, nextId);
    // The archive may be readable after its previous directory sync failed.
    confirmSourceRetirement(
      archiveFile,
      resolveGoalPath(ctx, GOALS_DIR, activePathForGoal(ctx, { ...source, activePath: undefined })),
    );
    baseline.assertSource();
    deleteChangeBaseline(ctx, sourceId);
    const existing = fs.existsSync(publishedFile);
    const goal = parseGoalFile(existing ? publishedFile : hiddenFile);
    if (!goal)
      throw new Error("No native successor was prepared for this handoff.");
    assertSameDraft(draft, goal);
    input.bindPrepared(nextId);
    assertContext();
    confirmDurable(existing ? publishedFile : hiddenFile);
    const focused = publishGoal(core, ctx, goal, current, existing);
    fs.rmSync(hiddenFile, { force: true });
    return focused;
  } finally {
    lock.release();
  }
}

async function prepareFromSource(
  core: GoalCore,
  ctx: ExtensionContext,
  input: GoalWorkflowSuccessorRequest,
  current: CurrentIdentity,
  assertContext: () => void,
) {
  const expected = { ...input.source };
  const checkSource = () => {
    assertContext();
    if (!isDeepStrictEqual(current(), expected) || !core.state.goal?.activePath)
      throw new Error("The paused source goal changed before handoff.");
    return core.state.goal;
  };
  const source = checkSource();
  const draft = buildDraft(ctx, source, input);
  const baseline = await prepareSuccessorBaseline(ctx, source.id);
  checkSource();
  await confirmDraft(core, ctx, draft);
  checkSource();
  const lock = acquireGoalLock(ctx, draft.id);
  try {
    const { hiddenFile, publishedFile } = progressPaths(
      ctx,
      source.id,
      draft.id,
    );
    if (fs.existsSync(publishedFile))
      throw new Error(
        "The successor is already published; focus it to continue.",
      );
    const prior = parseGoalFile(hiddenFile);
    if (prior) assertSameDraft(draft, prior);
    else GoalService.stageWorkflowSuccessor(ctx, draft);
    confirmDurable(hiddenFile);
    baseline.install(draft.id);
    input.bindPrepared(draft.id);
    const ownedSource = checkSource();
    if (loadGoalSettings(ctx.cwd).maxAutonomousRuns === 0)
      throw new Error("Enable native execution before retiring the original goal.");
    retireSource(core, ctx, ownedSource, draft.id);
    const focused = publishGoal(core, ctx, prior ?? draft, current, false);
    fs.unlinkSync(hiddenFile);
    return focused;
  } finally {
    lock.release();
  }
}

/** Creates or recovers one paused successor. Does not call the scheduler. */
export async function handoffPausedGoal(
  core: GoalCore,
  ctx: ExtensionContext,
  input: GoalWorkflowSuccessorRequest,
  current: CurrentIdentity,
): Promise<GoalWorkflowIdentity> {
  if (
    input.version !== 1 ||
    !/^[a-f0-9-]{36}$/.test(input.handoffId) ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(input.source.goalId) ||
    (!input.recover && input.source.status !== "paused")
  )
    throw new Error(
      "A paused source and an exact workflow handoff identity are required.",
    );
  const leaf = ctx.sessionManager.getLeafId();
  const file = ctx.sessionManager.getSessionFile();
  const assertContext = () => {
    input.assertCurrent();
    if (
      !ctx.isIdle() ||
      core.goalService.isTurnBuffered() ||
      ctx.sessionManager.getSessionId() !== input.source.sessionId ||
      ctx.sessionManager.getSessionFile() !== file ||
      ctx.sessionManager.getLeafId() !== leaf
    )
      throw new Error("The native context changed before handoff.");
  };
  assertContext();
  return input.recover
    ? recoverAfterArchive(core, ctx, input, current, assertContext)
    : prepareFromSource(core, ctx, input, current, assertContext);
}
