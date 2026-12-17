# pi-goal Agent Flow Design

How a goal moves from the user's request to an audited completion: who does
what, which tools the model sees, and how the runtime keeps going between
turns. For the module layout see [architecture](architecture.md).

## 1. Roles

| Role | Responsibility |
|---|---|
| User | Owns intent: starts, pauses, resumes, clears and focuses goals. |
| Executing agent | Works on the focused goal and reports outcomes through `update_goal`. |
| Auditor | An independent in-memory pi session that checks a completion claim against the workspace. |
| Runtime | Keeps state, prompts, the ledger, the widget and continuation. |

The user owns intent, the agent does the work, the auditor verifies, and the
runtime coordinates and records.

## 2. Overall flow

```text
user command (/goal, /sisyphus, /goal-*)
  -> guided draft and confirmation, or direct creation, or a lifecycle change
  -> runtime reconciles from disk and builds the request-only goal state
  -> agent works on the focused goal
  -> turn events update accounting and the ledger
  -> update_goal(complete) starts the auditor
  -> approved: archived at turn_end; rejected: goal stays open
```

## 3. State

- The goal pool: one file per open goal, `.pi/goals/active_goal_<timestamp>_<id>.md`.
- Session focus: the latest `pi-goal-focus` session entry. It is never written
  into goal files.
- `focusRevision`: bumps on every focus change. Pending completion and task
  confirmations carry it, so a result cannot land on a goal the session has
  since left.
- The ledger: one append-only file, `goal_events.jsonl`, with 29 event types
  covering creation, tweaks, focus, pause, resume, block, completion requests,
  audits, budgets, tasks and Oracle runs. It feeds the dashboard, activity
  feed, auditor-rejection memory and compaction text. Archived goals move to
  `.pi/goals/archived/`.

Before a focused command, tool or hook acts, the runtime re-reads the active
file, so edits made outside the session win over stale memory.

## 4. Commands

The user-owned palette has sixteen actions. Names can be changed in
`/goal-settings`; see [controls](controls.md).

| Command | Behavior |
|---|---|
| `/goal [seed]` | Guided regular-goal drafting, clarification where useful, then explicit confirmation |
| `/sisyphus [seed]` | Guided Sisyphus drafting with ordered-work constraints and explicit confirmation |
| `/goal-direct <objective>` | Direct regular-goal creation without drafting |
| `/sisyphus-direct <objective>` | Direct Sisyphus creation without drafting |
| `/goal-list` | List all open goals and the current focus |
| `/goal-status` | Read-only focused-goal summary plus other-open-goal count; append `verbose` for diagnostics or `health` for storage/runtime checks |
| `/goal-focus` | Choose this session's focused goal |
| `/goal-unfocus` | Detach the session without modifying the shared goal |
| `/goal-settings` | Fully operable settings editor for all eight persisted fields |
| `/goal-tweak <change>` | Guided, user-confirmed refinement of the focused objective and task plan |
| `/goal-clear` | Archive the focused goal after confirmation (cancel is a durable no-op) |
| `/goal-cancel` | Cancel the in-progress guided draft without creating a goal |
| `/goal-pause` | Pause the focused active goal (Esc also pauses) |
| `/goal-resume` | Resume a paused or blocked goal |

A Sisyphus goal is the same lifecycle with prompt-level differences: the
objective is numbered ordered steps with done criteria, and continuations tell
the agent not to skip or invent steps.

`/goal [seed]` and `/sisyphus [seed]` enter guided drafting. The agent can ask
questions through the installed pi-ask `ask_user` tool (pi-goal-x registers no
question tool of its own), and propose both a full objective and a
task tree in a single confirmation dialog. Confirm creates and focuses the goal
atomically; Continue Chatting retains the draft. `/goal-direct` and
`/sisyphus-direct` are the explicit immediate paths.

`/goal` and `/sisyphus` start a guided draft, stored as `pi-goal-draft`
session entries so it survives compaction and tree moves. The agent asks
questions with `goal_questionnaire`, then calls `propose_goal_draft` with the
objective and an optional task tree. One dialog offers Confirm or Continue
Chatting. Confirm creates and focuses the goal in one step. `/goal-tweak`
uses the same flow for the focused goal and records `goal_tweaked` only after
confirmation.

The model surface is CONSTANT — all six goal tools are installed once at
session start and never change (see 0.4.0): execution isolation during drafts
and with `disableTasks` is enforced by guards inside tool execute(), not by
swapping the advertised tool list. The registered set:

- exactly five execution tools — `create_goal`, `get_goal`, `update_goal`,
  `set_goal_tasks`, `update_goal_task` (the task tools enforce `disableTasks`
  and a `goalDraftActive` draft via their own guards);
- one drafting-only tool — `propose_goal_draft` — which rejects calls when no
  user-started draft is active; structured clarification is delegated to
  pi-ask's `ask_user` when that optional package is installed;
- ordinary pi work tools (`read`, `write`, `edit`, `bash`, ...) are never
  touched by the extension;
- invalid lifecycle calls are rejected by the executor with a concise
  state-aware result (e.g. `update_goal(blocked)` from a paused goal), not by
  hiding tools.

| Tool | Role |
|---|---|
| `create_goal` | Create and focus a goal after an explicit user request |
| `get_goal` | Read the goal: summary, or paged objective, tasks and history |
| `update_goal` | `complete` (audited), `blocked` (needs the same blocker three turns running), `paused` (with a reason) |
| `set_goal_tasks` | Create or replace the task tree, after confirmation |
| `update_goal_task` | Start, complete, skip or reopen one task, or a batch |
| `goal_questionnaire`, `propose_goal_draft` | Drafting only |

Only `disableTasks` removes the two task tools. Pause, resume, clear, focus and
settings are user commands, not tools. A wrong call, such as `blocked` from a
paused goal, is rejected with a short explanation instead of hiding the tool.

The `tool_call` handler:

- blocks the goal tools while a draft is open, and refuses the drafting tools
  when no draft is open;
- blocks work tools after a stop tool in the same turn (only `get_goal` is
  allowed);
- blocks work tools when the checkpoint behind the turn is stale;
- records whether the turn did real goal work.

## 7. Continuation

With `autoContinue`, the runtime queues a checkpoint turn after each agent turn
for the focused goal only. Each checkpoint names its goal id, so a checkpoint
that arrives after a focus change or archive is stale and cannot drive work.
Continuation stops when:

- the agent completes or blocks the goal;
- the user pauses, clears or aborts;
- the token budget is reached;
- a turn ends with no goal work (when idle pacing is on, it slows down first);
- a run allowance, wait or provider error holds it.

`GoalScheduler` stores this intent on the goal, so it survives a reload.
Provider errors back off and retry, and a goal that runs out of retries is
paused with the error as the reason. Details are in
[advanced usage](advanced-usage.md).

## 8. Completion and the audit

1. `update_goal(complete)` must come from an active or paused goal. Open
   `blockCompletion` tasks warn. The runtime appends `completion_requested`.
2. If `disabled` is set, the audit is skipped and `audit_skipped` is recorded.
3. Otherwise a `pi-goal-audit-event` message (phase `started`) is shown, the
   widget shows audit progress, and the auditor session starts. It sees the
   objective, the claim and goal metadata, can use `read`, `grep`, `find`,
   `ls` and `bash`, and must end with `<approved/>` or `<disapproved/>`. An
   error, abort or missing marker rejects.

   The auditor runs in a separate session that loads no extensions by
   default. That keeps our own tools out of it, but it also means a
   permission extension in the main session does not apply to it, and the
   auditor can read any file its `bash` can reach. This is not a sandbox. Turn
   on `auditorProjectResources` (or `oracle.projectResources` for the Oracle) to
   load the same packages and extensions as the main session, and they get
   their session start event.
4. The verdict is shown and recorded as `audit_result`. A rejection leaves the
   goal open and its objections are put in later prompts.
5. On approval the goal is marked complete in memory and archived at
   `turn_end`, with `goal_completed` appended and focus cleared.

Escape during an audit offers "complete without audit" or "continue working".

## 9. Blocked, paused, budget and compaction

- `blocked` records a stop reason and ends continuation. If the Oracle is
  enabled, one read-only consultation runs first.
- `/goal-pause` and Esc set `paused` with `autoContinue` off. `/goal-resume`
  restarts a paused or blocked goal.
- At the `token_budget` the goal becomes `budget_limited` once, a wrap-up
  reminder is sent, and continuations are cancelled. It never implies done.
- On compaction the runtime re-arms accounting and adds a short summary after
  compaction: the focus, recent events, the last rejection and the number of
  other open goals.

## 10. Design choices

- **Fixed tool list.** A stable list keeps the prompt cache; state-aware
  executors reject bad calls instead.
- **One mutation boundary.** `GoalService` fixes the order reconcile, write,
  ledger, memory, so handlers cannot corrupt files or the ledger.
- **No verification summary.** The auditor works from real artifacts, not from
  a claim written by the agent being checked.
- **Budget is not completion.** `budget_limited` stops work without saying done.
- **Disk is authoritative.** Reconciling first picks up outside edits and
  avoids bringing back deleted files.
- **Cross-process safety.** Each goal has a `revision`, and a short per-goal
  lock under `.pi/goals/.locks` guards writes. A stale writer gets a typed
  conflict. `update_goal_task` retries once only if the same task is
  unchanged.
