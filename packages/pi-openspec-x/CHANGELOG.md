# Changelog

## 0.5.3 — 2026-12-31

- **Fixed:** `/opsx:flow plan --agent` no longer repeats startup instructions after each tool result. If the delegation plan needs no changes and the current review already covers it, the planner is instructed to report that and finish instead of waiting or repeating checks.

## 0.5.2 — 2026-12-28

- **Fixed:** `opsx_review_spec` no longer discards a completed review when native delivery trims leading or trailing whitespace from a supervisor reply. Every reply still requires a matching delivery record.

## 0.5.1 — 2026-12-28

- **Changed:** Accept Goal-X 0.14.x alongside 0.13.x. With 0.14.x, final reviews retain user checklist extras alongside OPSX checks. OPSX audit instructions still take precedence.

## 0.5.0 — 2026-12-24

### Breaking Changes

- `/opsx:flow explore` now stays active across replies and Esc interruptions in the current session. If you relied on the previous Sandbox profile returning automatically, use `/sandbox-profile <previous-profile>` (or `/sandbox-profile none` if no profile was selected) before resuming ordinary work. Esc stops the current reply, not exploration.
- **Changed:** Ask follow-up questions directly or repeat `explore` with a new topic. A successful `plan`, `implement`, `resume` or `cancel` ends exploration. Checking `status`, dismissing a picker or declining a new plan does not.

## 0.4.8 — 2026-12-22

- Cancellation and plan review now use shared event helpers. Stop requests still require a separate exit check, and review progress and results stay scoped to the original delegation.

## 0.4.7 — 2026-12-22

- **Changed:** `/opsx:flow explore`, `plan` and `implement` now include the relevant steps from their OpenSpec skills automatically. Flow still controls change creation, review, delegation and Goal-X task tracking.
- **Fixed:** Starting Explore in a long conversation no longer rewrites the system prompt. Each exploration appends one hidden, turn-scoped message after the original topic, preserving the existing request prefix through tool calls and subsequent turns.

## 0.4.6 — 2026-12-20

- Append `-- <message>` to `/opsx:flow plan` or `plan --agent` to include notes in the first planning turn without sending a separate message. Notes can span multiple lines and are available to independent reviewers. Existing commands and approval steps are unchanged.
- `/opsx:flow plan --agent` can now create a change from the picker, even when the list is empty, or use a new ID you provide. After you confirm the full requirements, planning continues in the same turn with delegation instructions and independent review.
- `/opsx:flow` now suggests `--agent` and `--` for `plan` and `--agent` or `--direct` for `implement` when typing `-`, with brief descriptions. Existing change IDs and surrounding input are preserved; completion does not query changes or start a workflow.

## 0.4.5 — 2026-12-20

- `/opsx:flow plan` now shows the path and type of a conflicting user schema. For symbolic links, it also shows the target and whether it exists. External entries remain untouched.
- Host checks now use a temporary OpenSpec data directory so they no longer leave broken schema links in your account.

## 0.4.4 — 2026-12-17

- **Breaking:** Upgrade pi-goal-x to 0.13.x, pi-sandbox to 0.10.x and pi-subagents to 0.26.x together with OPSX. Replan checks now use the Goal-X 0.13 goal file parser.
- **Breaking:** OPSX no longer adds a second write check to Worker tool calls. The default `opsx-worker` profile still protects `openspec/`. If you override that profile, include `denyWrite: ["openspec"]` in its filesystem rules to keep this protection.
- Research new plans with sandboxed Bash under `opsx-explore` before approving the full requirements. Both the picker and named creation keep research isolated through feedback and automatic retries.
- Gap analysis, plan review and final audit can use Bash for read-only inspection under `opsx-reviewer`. They still cannot use edit, write or delegation tools. Native review failures now include the reported reason when available.

## 0.4.3 — 2026-12-16

- Review `requirements.md` in a scrollable dialog with fixed actions. Initial approval shows Markdown; edits appear side by side at 120 content columns or wider and as a unified diff on narrower screens.
- Enter multiline feedback without losing the preview. Use the keyboard or click a button once to select it and again to act. Approval still writes the original candidate text, and external changes still require a fresh review.

## 0.4.2 — 2026-12-15

- Fix planning for existing changes with a zero-byte `requirements.md`, including read-only placeholders created by Linux bubblewrap. OPSX now requests full-text approval without manual file edits and rejects empty requirements at review time. Non-empty files still require local edits and diff approval.

## 0.4.1 — 2026-12-15

- Fix `/opsx:flow plan <id>` for a new change ID. Planning now asks for approval of the full requirements before creating the requested change, without opening the picker or requiring a second command.
- Fix review questions failing in long planning conversations. The Supervisor now forks an isolated, tool-free session at submission, reuses it for follow-up questions and releases it when the review ends. The model context window still applies.
- Preserve the parent request prefix and reuse default session affinity for compatible OpenAI Completions models to improve first-answer cache reuse without sharing session identity.

## 0.4.0 — 2026-12-15

- **Breaking:** New plans require full-text approval of `requirements.md` before creation. For existing changes without this file, confirm the requirements once and obtain a new review. Later edits use a single batch diff, and external changes invalidate prior approval of the plan revision.
- Derive the user-level `opsx-spec-driven` schema on demand for the built-in workflow. Machines and CI reading these changes also need the schema. Custom workflows and existing changes keep their schema.
- Reviewers can check relevant dialogue on demand. Reviews now distinguish engineering blockers, user decisions, scope overreach and non-blocking suggestions; declining optional suggestions preserves the current OKAY.
- Require the reviewer and worker sandbox profiles in native children. Workers inherit source permissions but cannot write to `openspec/`. Upgrade pi-sandbox to 0.9.5 for temporary requirements protection in the main session; if protection cannot be confirmed, OPSX asks before proceeding.

## 0.3.7 — 2026-12-11

- Use OpenSpec CLI capabilities instead of a runtime version allowlist. OpenSpec 2.2.0 is the CI and release test baseline; other versions can run when their command outputs satisfy the relevant contracts. Change selection now distinguishes a missing OpenSpec root from a mismatched project root or invalid CLI output.
- Count reported gap analysis and plan review subagent usage in Pi session totals through the native tool result. Missing or invalid usage is not invented; cancelled, failed, or timed-out runs may be incomplete and earlier sessions are not backfilled.

## 0.3.6 — 2026-12-11

- `/opsx:flow plan`, `plan --agent`, and `implement` can omit the change ID. They use the current OPSX flow or a verified Goal-X binding; otherwise, Pi asks you to choose an unarchived change in the current project, even if there is only one. OPSX does not remember the last selection after reopening a session.
- **Breaking:** Bare `/opsx:flow plan` no longer creates a change immediately. With no current association, select **Create a new change** to start the existing naming and planning flow. Esc cancels without starting anything.
- Explicit IDs still work. Selecting a change does not bypass review, implementation mode selection, or Goal-X confirmation.

## 0.3.5 — 2026-12-09

- Show the current OpenSpec change and its phase in the optional Starline status pill. Click for the full change ID, the current revision’s review verdict, and any confirmed blocker. `/opsx:flow status` remains available without Starline.
- Use Goal-X 0.12.10 or newer within the supported range for immediate refresh on native goal focus changes.
- Planning instructions now make the existing implementation gate explicit: only an independent `OKAY` for the current plan revision allows the user to start `/opsx:flow implement`. After a complete review returns `ITERATE` or `REJECT`, the tool tells the planner to fix the blockers and resubmit in the same turn, rather than offering to implement an unapproved plan. The plugin does not automatically dispatch another review.
- `/opsx:flow explore <topic>` now records the topic as a normal user message when no Goal-X goal is focused. Starting a fresh session this way gives `/resume` a default title and lets first-prompt hooks such as Hindsight see the topic. The exploration Sandbox profile still takes effect before the first model request.

## 0.3.4 — 2026-12-09

- Complete foreground plan reviews show elapsed time and live activity in the tool card. Expand the card to preview recent reviewer output, or open `/subagents-fleet` to inspect the native transcript. The same tool call still returns the final verdict; gap analysis and implementation gating are unchanged.

## 0.3.3 — 2026-12-09

- Complete plan reviews now use `planReviewTimeoutSeconds` from project or global configuration, defaulting to 600 seconds. The parent waits an additional 15 seconds for the native terminal response; gap analysis and final Goal-X audits are unchanged.

## 0.3.2 — 2026-12-09

- Repeating `/opsx:flow plan <change-id>` for a plan already active in the current session and branch shows its status instead of rejecting a stale Sandbox lease or starting another turn.
- Delegation planning and independent review can continue after a Sandbox policy refresh if the planner role, profile, and filesystem isolation still match. Startup, implementation handoff, and cleanup retain their strict lease checks.

## 0.3.1 — 2026-12-08

- `/opsx:flow explore` now requires active filesystem isolation and Sandbox-managed Bash. Read-only Bash queries such as `git diff` work without an OPSX tool whitelist.
- Exploration uses `opsx-explore`, which grants no additional workspace writes by default. Sandbox keeps its native rules, including the Bash temporary-path rule under `/tmp/agents`, user profile overrides, and session grants. OPSX restores the previous profile if `opsx-explore` is still selected; it does not undo session grants or override a different profile selected by the user.
- File access does not authorize OPSX workflow operations. Exploration tells the assistant not to create changes; files written under `openspec/` where Sandbox permits it do not start planning or authorize review or implementation.

## 0.3.0 — 2026-12-03

- **Breaking:** Use `/opsx:flow` for exploration, planning, implementation, status, resume and cancel. The old slash commands have no aliases. The separate approval step and OPSX-specific task acceptance and verification protocols are gone. Old goal-only binding filenames are not migrated.
- Explore without writing project files; explicitly start planning to create and review a new change in one flow. `plan --agent` adds delegation orchestration, and agent implementation requires independent review of that scope for the current revision.
- Complete plan reviews can answer supervisor questions within the original review run through a read-only side session; only that run's final verdict can be recorded.
- Use native Goal-X auditing and Subagents results. Replanning can hand off to a new goal with the original execution baseline, and cancellation keeps workspace files by default with optional explicit backup and rollback.
- Generate local workflow skeletons from live OpenSpec schema discovery, with asynchronous CLI queries and a verified, versioned skill cache.
- Upgrade the companion packages to Goal-X 0.12.7+, Sandbox 0.9.4+ and Subagents 0.25.4+ within the supported ranges. Pi 1.5.2–1.5.x and OpenSpec 1.14.3–1.14.x are supported.

## 0.2.3 — 2026-11-15

- Fix `Cannot find module '@earendil-works/pi-schema'` on Pi 1.5. Pi neither
  maps that specifier for extensions nor installs peer dependencies of managed
  packages, so declaring it as a peer dependency never provided it. It is now a
  runtime dependency, which Pi installs next to the plugin.

## 0.2.2 — 2026-11-05

- Require Pi 1.5.0 or newer and build tool parameter schemas with
  `@earendil-works/pi-schema` instead of TypeBox. Preserve existing required
  fields, bounds, and open/closed-object validation semantics.

## 0.2.1

- Support Pi 1.2+ custom-message wakeups in child report handlers. A wakeup
  retains the current user-dispatch attempt without allowing an unverified
  message to authorize a report; a new user dispatch creates a fresh attempt.
- Include the extension's generated public type declaration in the package.

## 0.2.0

Child report tools are now scoped to the subagents that own them, and the
parent session no longer transcribes reports.

- **Breaking:** `report_gap_analysis`, `report_plan_review` and `report_work`
  are no longer registered in the main session. Each is loaded only by its own
  opsx child extension (`subagentOnlyExtensions`), so a parent session sees
  neither the tools nor their prompt rules.
- Child reports are received by the plugin from native subagent results, the
  canonical v3 session record and the native `status.json`, and are bound to a
  specific flow, run and attempt nonce. No parent-side review tool is required.
- Completion gating reads the accepted ready receipt of the task's latest run
  rather than anything the parent model restates, so a failed, superseded or
  stale-attempt report cannot authorize a tick.
- A cold restart restores the flow, the gate and its dispatch observations from
  the branch, so previously earned receipts keep working after a restart.
- A new dispatch invalidates the task's earlier receipt; ordinary goals keep
  their original behaviour and `--direct` flows keep their own completion
  events without worker conditions.

## 0.1.0

Historical release notes. The old command names and skill behavior below are retained only to explain migration from 0.1.0 to the current source.

- Official-track skills extracted from the installed OpenSpec CLI, cached by
  CLI version under `<agentDir>/cache/pi-openspec-x/skills/<version>/`.
- `/opsx:plan`: planner sandbox mode, append-only per-artifact instruction
  injection, gap analysis, plan review gate, user approval gate.
- `/opsx:implement`: agent (opsx-agent + opsx-worker dispatches) and direct
  main-session modes on a pi-goal-x execution base, with a final completion
  audit pointing at the read-only opsx-reviewer.
- Runtime-registered opsx subagents and structured reporting tools.
- Versioned lifecycle bus events and a literal pi-notify bridge.
