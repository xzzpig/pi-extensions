import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalDraftingFocus } from "./goal-draft.ts";
import type { GoalCore } from "./goal-state.ts";
import { nowIso } from "./goal-record.ts";

export type GoalDraftMode = GoalDraftingFocus | "tweak";

export const DRAFT_ENTRY = "pi-goal-draft";
export const DRAFT_ENTRY_VERSION = 1;

/**
 * Branch-local durable draft session, persisted through custom session entries
 * so an unconfirmed draft survives compaction and tree navigation. It is never
 * a project goal file or ledger event.
 */
export interface GoalDraftSession {
	version: 1;
	mode: GoalDraftMode;
	seed: string;
	targetGoalId?: string;
	startedAt: string;
	auditorEnabled: boolean;
	/** Why an autonomous agent proposed this revision; absent for user-initiated tweaks. */
	reason?: string;
	/** True when this draft was created by an agent-initiated tweak proposal. */
	agentInitiated?: boolean;
	/** Tombstone marker: set when the draft is cancelled, confirmed, or replaced. */
	clearedAt?: string;
}

export interface ActiveGoalDraft {
	mode: GoalDraftMode;
	originalTopic: string;
	targetGoalId?: string;
	startedAt: string;
	auditorEnabled: boolean;
	/** Why an autonomous agent proposed this revision; absent for user-initiated tweaks. */
	reason?: string;
	/** True when this draft was created by an agent-initiated tweak proposal. */
	agentInitiated?: boolean;
}

const activeDrafts = new WeakMap<WeakKey, ActiveGoalDraft>();

export function setActiveDraft(core: GoalCore, draft: ActiveGoalDraft): void {
	activeDrafts.set(core, draft);
	core.state.goalDraftActive = true;
}

export function activeDraft(core: WeakKey): ActiveGoalDraft | undefined { return activeDrafts.get(core); }

export function clearMismatchedTweak(core: GoalCore, next: string | null): void {
    const draft = activeDraft(core);
    if (next && draft?.mode === "tweak" && draft.targetGoalId !== next) clearGoalDrafting(core);
}

export function hasActiveDraft(core: WeakKey): boolean { return activeDraft(core) !== undefined; }

export function draftSessionEntry(core: GoalCore, session: GoalDraftSession): void {
	try {
		core.pi.appendEntry(DRAFT_ENTRY, session);
	} catch {
		// Draft-session entry append is best-effort; a failed append must not break drafting.
	}
}

export function clearGoalDrafting(core: GoalCore, ctx?: ExtensionContext): void {
	if (!activeDrafts.has(core)) return;
	const existing = activeDrafts.get(core)!;
	activeDrafts.delete(core);
	core.state.goalDraftActive = false;
	// Tombstone the durable entry: the last entry wins on rehydration.
	draftSessionEntry(core, { version: 1, mode: existing.mode, seed: existing.originalTopic, targetGoalId: existing.targetGoalId, startedAt: existing.startedAt, auditorEnabled: existing.auditorEnabled, clearedAt: nowIso() });
	void ctx;
}

/**
 * Rehydrate a durable draft on session_start / session_tree. Restores the
 * transient drafting profile only for a valid, un-cleared draft whose tweak
 * target still matches the focused goal; stale tweak drafts are tombstoned.
 */
export function rehydrateDraft(core: GoalCore, ctx: ExtensionContext): void {
	activeDrafts.delete(core);
	let session: GoalDraftSession | null = null;
	try {
		const entries = ctx.sessionManager.getBranch();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type === "custom" && entry.customType === DRAFT_ENTRY) {
				session = entry.data as GoalDraftSession;
				break;
			}
		}
	} catch {
		session = null;
	}
	if (!session || session.version !== DRAFT_ENTRY_VERSION || session.clearedAt) {
		// No durable draft: make sure a previous drafting state is not left
		// active (e.g. after a stale entry or an interrupted session). The tool
		// surface is constant now — no profile restore needed.
		core.state.goalDraftActive = false;
		return;
	}
	if (session.mode === "tweak") {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (!core.state.goal || core.state.goal.id !== session.targetGoalId) {
			// The tweak target is gone or no longer focused — the draft is stale.
			draftSessionEntry(core, { ...session, clearedAt: nowIso() });
			ctx.ui.notify("The goal tweak draft is stale (its target goal changed); it was discarded.", "warning");
			core.state.goalDraftActive = false;
			return;
		}
	}
	activeDrafts.set(core, { mode: session.mode, originalTopic: session.seed, targetGoalId: session.targetGoalId, startedAt: session.startedAt, auditorEnabled: session.auditorEnabled, ...(session.reason ? { reason: session.reason } : {}), ...(session.agentInitiated ? { agentInitiated: true } : {}) });
	core.state.goalDraftActive = true;
}
