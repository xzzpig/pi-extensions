/**
 * The `/sessions` TUI picker component.
 *
 * A thin view over `PickerState`: this file decides how the state looks and
 * which keystroke does what, but it never reads the filesystem, archives or
 * restores anything itself. Every action goes through the callbacks in
 * `SessionPickerProps`, so the command layer owns loading, moving files and
 * switching sessions.
 *
 * Rows, header, hints, search and the viewport are rendered by `ListView` from
 * `@sion10032/pi-ui-kit`; this adapter only maps state to display rows and
 * claims the custom keys before the list sees them.
 */
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	matchesKey,
	truncateToWidth,
	type Component,
	type KeyId,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { ListView, type ListHint, type ListRow } from "@sion10032/pi-ui-kit";

import { displayTitle, relativeTime } from "./paths.ts";
import { hasName } from "./search.ts";
import type { ArchiveAction, PickerState } from "./picker-state.ts";
import type { TreeRow } from "./sessions.ts";
import type { Scope, SessionRecord } from "./types.ts";
import type { SubtreePlan } from "./fork/subtree-plan.ts";

/** Array.push-style callbacks may return a number; only promises signal completion. */
type PickerActionResult = void | Promise<void> | number;

/** Rows rendered at once, matching the native session picker. */
const MAX_VISIBLE = 10;

/**
 * Per-row expand/collapse keys. Deliberately unset while no dedicated pair is
 * chosen; `setSelectedExpanded` and the handler stay so assigning a pair here
 * restores the feature. `whenSearchEmpty` keeps plain arrows from stealing
 * cursor movement if they are chosen later. Candidates:
 *   { collapse: "alt+-", expand: "alt+=" }
 *   { collapse: "left", expand: "right", whenSearchEmpty: true }
 */
const ROW_EXPAND_KEYS:
	| { collapse: KeyId; expand: KeyId; whenSearchEmpty?: boolean }
	| undefined = undefined;

/** A pending archive or delete action, waiting for Enter to confirm. */
type Confirmation =
	| {
		kind: "archive";
		record: SessionRecord;
		action: ArchiveAction;
		/** Descendant count captured when the prompt was opened. */
		children: number;
		sessions?: number;
	  }
	| {
		kind: "delete";
		record: SessionRecord;
		children: number;
		sessions?: number;
		shared?: boolean;
	  };

export interface SessionPickerProps {
	onMove?(data: string): boolean;
	moveDialog?(): Component | undefined;
	state: PickerState;
	theme: Theme;
	tui: TUI;
	keybindings: KeybindingsManager;
	/** Resume the selected session, restoring it first when needed. */
	onResume(record: SessionRecord): PickerActionResult;
	/**
	 * Rename the record; the owner writes the name and refreshes the rows.
	 * Optional so a caller that cannot rename simply gets no `ctrl+r`, the same
	 * way the native picker hides rename when it has no handler.
	 */
	onRename?(record: SessionRecord, name: string): void;
	/**
	 * Delete the record together with its subtree. Optional like `onRename`: no
	 * handler means the picker does not claim `ctrl+d`.
	 */
	onDelete?(record: SessionRecord): PickerActionResult;
	/** Explain why `ctrl+d` did nothing: the running session, or its subtree. */
	onDeleteRefused?(reason: "current" | "protected"): void;
	/** Archive or unarchive the record; the owner refreshes the rows. */
	onToggleArchive(record: SessionRecord): PickerActionResult;
	/** Keep remote mutations serialized with picker interaction until they settle. */
	waitForAction?(record: SessionRecord): boolean;
	onActionError?(error: unknown): void;
	onCancel(): void;
	/** Called on a host-scheduled frame, including the initial mounted render. */
	onRender?(): void;
	remoteLabel?(record: SessionRecord): string | undefined;
	scanningRemote?(): boolean;
	canAct?(record: SessionRecord): boolean;
	canRename?(record: SessionRecord): boolean;
	onRenameRefused?(record: SessionRecord): void;
	onPlanRefused?(reason: Extract<SubtreePlan, { kind: "refused" }>["reason"]): void;
	planCurrent?(record: SessionRecord): boolean;
	onPlanError?(error: unknown): void;
	onLoadingAction?(): void;
	/** Text mode and query lifecycle are owned by the command layer. */
	onTextModeChange?(enabled: boolean): void;
	onQueryChange?(query: string): void;
	/** Called after a scope switch so the owner can reload that scope. */
	onReload?(scope: Scope): void;
}

function expansionLabel(state: PickerState): string {
	if (state.expansionMode === "collapsed") return "Collapsed";
	if (state.expansionMode === "children") return "Children";
	return "All";
}

function archiveFilterLabel(state: PickerState): string {
	if (state.archiveFilter === "active") return "Active";
	if (state.archiveFilter === "archived") return "Archived";
	return "All";
}

function scopeLabel(state: PickerState): string {
	return state.scope === "current" ? "Current Folder" : "All";
}

function sortLabel(state: PickerState): string {
	if (state.sort === "threaded") return "Threaded";
	if (state.sort === "recent") return "Recent";
	return "Relevance";
}

/** The stable row identity: the session file path never changes per record. */
function rowKey(row: TreeRow): string {
	return row.record.info.path;
}

export class SessionPicker implements Component {
	private readonly props: SessionPickerProps;
	private readonly list: ListView;
	private releasingRows = false;
	/** Set while `ctrl+a` waits for Enter on a parent with children. */
	private confirming: Confirmation | undefined;
	/** Set while an asynchronous remote plan is being resolved. */
	private planning: { token: number; record: SessionRecord; kind: "archive" | "delete" } | undefined;
	private planToken = 0;
	/** Set while a remote archive/delete action is executing. */
	private executing = false;
	/** Set while `ctrl+r` edits the selected session's name. */
	private rename: { record: SessionRecord; input: Input } | undefined;
	/** Last render width, so the loading and prompt lines truncate like before. */
	private renderWidth = 80;

	constructor(props: SessionPickerProps) {
		this.props = props;
		const { state } = props;
		this.list = new ListView({
			theme: props.theme,
			tui: Object.create(props.tui, {
				requestRender: { value: () => { if (!this.releasingRows) props.tui.requestRender(); } },
			}),
			keybindings: props.keybindings,
			title: () => `Sessions (${scopeLabel(state)})`,
			right: () => {
				const scope = state.scope === "current"
					? `${props.theme.fg("accent", "◉ Current Folder")}${props.theme.fg("muted", " | ○ All")}`
					: `${props.theme.fg("muted", "○ Current Folder | ")}${props.theme.fg("accent", "◉ All")}`;
				const name = `${props.theme.fg("muted", "Name: ")}${props.theme.fg("accent", state.namedOnly ? "Named" : "All")}`;
				const sort = `${props.theme.fg("muted", "Sort: ")}${props.theme.fg("accent", sortLabel(state))}`;
				const expand = `${props.theme.fg("muted", "Expand: ")}${props.theme.fg("accent", expansionLabel(state))}`;
				const filter = `${props.theme.fg("muted", "Filter: ")}${props.theme.fg("accent", archiveFilterLabel(state))}`;
				return `${scope}  ${expand}  ${name}  ${sort}  ${filter}`;
			},
			hints: () => this.hints(),
			prompt: () => this.executing ? [props.theme.fg("muted", "Working…"), ""] : this.confirming === undefined
				? []
				: [
					props.theme.fg("error", truncateToWidth(this.confirmationPrompt(), this.renderWidth, "…")),
					// The old header kept a blank line between the prompt and the search.
					"",
				],
			rows: () => state.rows().map((row): ListRow => {
				const { info } = row.record;
				if (row.record.observation?.error) return { key: rowKey(row), label: displayTitle(info) };
				const rightParts: string[] = [];
				if (row.record.archived) rightParts.push("[archived]");
				if (state.showPath) rightParts.unshift(info.path);
				rightParts.push(String(info.messageCount));
				rightParts.push(relativeTime(row.record.archived ? row.record.archiveDate : info.modified));
				return {
					key: rowKey(row),
					label: props.remoteLabel?.(row.record) ?? displayTitle(info),
					color: state.isCurrent(row.record) ? "accent" : hasName(info) ? "warning" : undefined,
					badge: row.descendantCount > 0 ? `↳${row.descendantCount}` : undefined,
					right: rightParts,
					depth: row.depth,
					isLast: row.isLast,
					ancestorContinues: row.ancestorContinues,
				};
			}),
			selectedKey: () => {
				const row = state.selectedRow();
				return row === undefined ? undefined : rowKey(row);
			},
			onMove: (delta) => state.move(delta),
			onOpen: (row) => {
				state.noteUserAction();
				const record = state.rows().find((candidate) => rowKey(candidate) === row.key)?.record;
				if (record !== undefined) this.runConfirmedAction(record, () => props.onResume(record));
			},
			onCancel: () => props.onCancel(),
			search: {
				query: () => state.query,
				onChange: (query) => {
					const wasFull = state.fullText;
					state.setQuery(query);
					if (wasFull && !state.fullText) props.onTextModeChange?.(false);
					props.onQueryChange?.(state.query);
				},
			},
			afterSearch: () => [
				state.loading
					? props.theme.fg("dim", truncateToWidth(`  ${this.loadingText()}`, this.renderWidth, "…"))
					: this.planning ? props.theme.fg("dim", truncateToWidth("  Checking session plan…", this.renderWidth, "…")) : "",
			],
			emptyText: () => this.emptyText(),
			maxVisible: MAX_VISIBLE,
		});
	}

	handleInput(data: string): void {
		const { keybindings: kb, state, tui } = this.props;

		const dialog = this.props.moveDialog?.();
		if (dialog) { dialog.handleInput?.(data); tui.requestRender(); return; }

		if (this.executing) {
			if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c"))
				this.props.onCancel();
			tui.requestRender();
			return;
		}

		// The rename panel owns every key while it is open: Enter saves, Esc
		// cancels, the rest is text.
		if (this.rename !== undefined) {
			if (kb.matches(data, "tui.select.confirm")) {
				const { record, input } = this.rename;
				this.rename = undefined;
				this.props.onRename?.(record, input.getValue());
			} else if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
				this.rename = undefined;
			} else {
				this.rename.input.handleInput(data);
			}
			tui.requestRender();
			return;
		}

		// A pending archive owns every key: Enter confirms, Esc cancels, the
		// rest must not leak into the filter or the list.
		if (this.confirming !== undefined) {
			if (kb.matches(data, "tui.select.confirm")) {
				const pending = this.confirming;
				this.confirming = undefined;
				if (pending.kind === "archive")
					this.runConfirmedAction(pending.record, () => this.props.onToggleArchive(pending.record));
				else if (this.props.onDelete !== undefined)
					this.runConfirmedAction(pending.record, () => this.props.onDelete!(pending.record));
			} else if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
				this.confirming = undefined;
			}
			tui.requestRender();
			return;
		}

		// A pending remote plan owns every key: Enter cannot submit before the
		// real plan arrives, and cancel invalidates the late result.
		if (this.planning !== undefined) {
			if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
				this.planning = undefined;
				this.planToken++;
				this.props.onCancel();
			}
			tui.requestRender();
			return;
		}

		if (this.props.onMove?.(data)) { state.noteUserAction(); tui.requestRender(); return; }

		// Claim the custom control keys before the list sees them. `matchesKey`
		// covers both legacy control bytes and the Kitty keyboard protocol's
		// CSI-u sequences, so ctrl+e/ctrl+a work in terminals that negotiate it.
		if (matchesKey(data, "ctrl+f") || kb.matches(data, "app.tools.expand")) {
			state.toggleFullText();
			this.props.onTextModeChange?.(state.fullText);
			tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+t")) {
			state.cycleArchiveFilter();
			this.props.onReload?.(state.scope);
			tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+e")) {
			state.cycleExpansion();
			tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+a")) {
			this.archiveSelected();
			tui.requestRender();
			return;
		}
		// Delete follows the native picker: `ctrl+d` always, and
		// `ctrl+backspace` only while the filter is empty, so the same key can
		// still delete a word inside the query.
		if (this.props.onDelete !== undefined && kb.matches(data, "app.session.delete")) {
			this.deleteSelected();
			tui.requestRender();
			return;
		}
		if (
			this.props.onDelete !== undefined
			&& kb.matches(data, "app.session.deleteNoninvasive")
			&& state.query.length === 0
		) {
			this.deleteSelected();
			tui.requestRender();
			return;
		}

		// `ctrl+r`: rename in place. The input starts from the session's own
		// name, as the native picker does, so an unnamed session starts empty.
		if (kb.matches(data, "app.session.rename") && this.props.onRename !== undefined) {
			state.noteUserAction();
			if (state.loading) return;
			const row = state.selectedRow();
			if (row !== undefined && this.props.canRename !== undefined && !this.props.canRename(row.record)) {
				this.props.onRenameRefused?.(row.record);
			} else if (row !== undefined && (this.props.canAct?.(row.record) ?? true)) {
				const input = new Input({ prompt: "> " });
				// Type the name in rather than `setValue`: `setValue` leaves the
				// cursor at 0, so the first typed character would land in front of
				// the existing name instead of after it.
				input.handleInput(row.record.info.name ?? "");
				this.rename = { record: row.record, input };
			}
			tui.requestRender();
			return;
		}

		if (kb.matches(data, "tui.input.tab")) {
			state.cycleScope();
			// The picker only holds the scope's records it was given; switching
			// to `all` has to be loaded by whoever opened the picker.
			this.props.onReload?.(state.scope);
			tui.requestRender();
			return;
		}
		if (kb.matches(data, "app.session.toggleSort")) {
			state.cycleSort();
			tui.requestRender();
			return;
		}
		if (kb.matches(data, "app.session.toggleNamedFilter")) {
			state.toggleNamed();
			tui.requestRender();
			return;
		}
		if (kb.matches(data, "app.session.togglePath")) {
			state.togglePath();
			tui.requestRender();
			return;
		}

		// Per-row expand/collapse is intentionally unbound until a dedicated key
		// pair is chosen; the handler and PickerState methods stay in place.
		if (ROW_EXPAND_KEYS !== undefined) {
			const searchEmpty = state.query.length === 0;
			if (!ROW_EXPAND_KEYS.whenSearchEmpty || searchEmpty) {
				if (matchesKey(data, ROW_EXPAND_KEYS.expand)) {
					state.setSelectedExpanded(true);
					tui.requestRender();
					return;
				}
				if (matchesKey(data, ROW_EXPAND_KEYS.collapse)) {
					state.setSelectedExpanded(false);
					tui.requestRender();
					return;
				}
			}
		}

		// Navigation, search, confirm and cancel belong to the kit.
		this.list.handleInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.props.moveDialog?.() || this.executing || this.planning !== undefined || this.confirming !== undefined) return { handled: true };
		return this.list.handleMouse(event);
	}

	render(width: number): string[] {
		const dialog = this.props.moveDialog?.();
		if (dialog) return dialog.render(width);
		this.props.onRender?.();
		const safeWidth = Math.max(1, width);
		this.renderWidth = safeWidth;
		const { theme } = this.props;
		if (this.rename !== undefined) {
			return [
				theme.bold("Rename Session"),
				...this.rename.input.render(safeWidth),
				"",
				theme.fg("dim", truncateToWidth("enter to save · esc to cancel", safeWidth, "…")),
				"",
			];
		}
		return this.list.render(safeWidth);
	}

	private loadingText(): string {
		const { state } = this.props;
		if (this.props.scanningRemote?.()) return "Loading archived sessions… scanning remote directory";
		if (state.loadingPhase === "archive" && state.loadingTotal > 0) {
			return `Loading archived sessions… ${state.loadingLoaded}/${state.loadingTotal}`;
		}
		const label = state.scope === "all" ? "Loading all sessions" : "Loading sessions";
		const progress = state.loadingTotal > 0 ? ` ${state.loadingLoaded}/${state.loadingTotal}` : "";
		return `${label}…${progress}`;
	}

	private emptyText(): string {
		const { state } = this.props;
		if (state.loading) return "";
		return state.query.trim() !== ""
			|| state.archiveFilter !== "active"
			|| state.namedOnly
			? "No sessions match the current filter."
			: state.scope === "current"
				? "No sessions in current folder. Press Tab to view all."
				: "No sessions found.";
	}

	private hints(): ListHint[][] {
		const { state } = this.props;
		if (this.executing || this.confirming !== undefined) return [];
		// `ListView` styles each key dim and each label muted.
		return [
			[
				{ key: "Text:", label: state.fullText ? "Full" : "Title" },
				{ key: "tab", label: "scope" },
				{ key: "re:<pattern>", label: 'regex · "phrase" exact' },
			],
			// Browsing keys and action keys each get a line: one combined line no
			// longer fits 80 columns once rename and delete are listed.
			[
				{ key: "ctrl+e", label: "mode" },
				{ key: "ctrl+t", label: "filter" },
				{ key: "ctrl+s", label: "sort" },
				{ key: "ctrl+n", label: "named" },
				{ key: "ctrl+p", label: `path (${state.showPath ? "on" : "off"})` },
			],
			[
				{ key: "ctrl+a", label: "archive" },
				{ key: "ctrl+r", label: "rename" },
				...(this.props.onMove ? [{ key: "ctrl+g", label: "move" }] : []),
				{ key: "ctrl+d", label: "delete" },
			],
		];
	}

	releaseRenderedRows(): void {
		// Invalidation clears the kit's mouse map. Never enqueue a frame on close.
		this.releasingRows = true;
		try { this.list.invalidate(); } finally { this.releasingRows = false; }
	}

	invalidate(): void {
		this.rename?.input.invalidate();
		this.list.invalidate();
	}

	/** `ctrl+a`: every archive/unarchive action asks for confirmation first. */
	private archiveSelected(): void {
		const { state } = this.props;
		state.noteUserAction();
		if (state.loading) { this.props.onLoadingAction?.(); return; }
		const row = state.selectedRow();
		if (row === undefined || !(this.props.canAct?.(row.record) ?? true)) return;
		const kind = row.record.archived ? "restore" : "archive";
		const asyncPlan = state.operationPlanAsync(row.record, kind);
		if (asyncPlan) { this.beginAsyncPlan(row.record, "archive", asyncPlan); return; }
		const plan = state.operationPlan(row.record, kind);
		this.openArchiveConfirmation(row.record, plan);
	}

	private openArchiveConfirmation(record: SessionRecord, plan: SubtreePlan | undefined): void {
		const { state } = this.props;
		if (plan?.kind === "refused") { this.props.onPlanRefused?.(plan.reason); return; }
		const action = plan ? (plan.kind === "deferred" ? "deferred-archive" : record.archived ? "unarchive" : "archive") : state.archiveAction();
		if (action === "none") return;
		const children = plan?.kind === "ok" ? Math.max(0, plan.sessions - 1) : plan?.kind === "deferred" ? 0 : state.descendantCount(record);
		this.confirming = { kind: "archive", record, action, children, sessions: plan?.kind === "ok" ? plan.sessions : undefined };
	}

	/** `ctrl+d`: ask first, and never for the session pi is still writing. */
	private deleteSelected(): void {
		const { state } = this.props;
		state.noteUserAction();
		if (state.loading) { this.props.onLoadingAction?.(); return; }
		const row = state.selectedRow();
		if (row === undefined || !(this.props.canAct?.(row.record) ?? true)) return;
		const asyncPlan = state.operationPlanAsync(row.record, "delete");
		if (asyncPlan) { this.beginAsyncPlan(row.record, "delete", asyncPlan); return; }
		const plan = state.operationPlan(row.record, "delete");
		this.openDeleteConfirmation(row.record, plan);
	}

	private openDeleteConfirmation(record: SessionRecord, plan: SubtreePlan | undefined): void {
		const { state } = this.props;
		if (plan?.kind === "refused") { this.props.onPlanRefused?.(plan.reason); return; }
		const action = plan?.kind === "ok" ? "delete" : state.deleteAction();
		if (action === "none") {
			this.props.onDeleteRefused?.("current");
			return;
		}
		if (action === "protected") {
			this.props.onDeleteRefused?.("protected");
			return;
		}
		// Count every loaded descendant, as the archive prompt does: a query or a
		// hidden subagent subtree must not make the number lie.
		this.confirming = { kind: "delete", record, children: plan?.kind === "ok" ? Math.max(0, plan.sessions - 1) : state.descendantCount(record), sessions: plan?.kind === "ok" ? plan.sessions : undefined, ...(record.observation === undefined ? {} : { shared: true }) };
	}

	private beginAsyncPlan(record: SessionRecord, kind: "archive" | "delete", promise: Promise<SubtreePlan>): void {
		const token = ++this.planToken;
		this.planning = { token, record, kind };
		this.confirming = undefined;
		promise.then((plan) => {
			if (this.planning?.token !== token) return;
			this.planning = undefined;
			if (this.props.planCurrent?.(record) === false) { this.props.tui.requestRender(); return; }
			if (kind === "delete") this.openDeleteConfirmation(record, plan);
			else this.openArchiveConfirmation(record, plan);
			this.props.tui.requestRender();
		}, (error) => {
			if (this.planning?.token !== token) return;
			this.planning = undefined;
			if (this.props.planCurrent?.(record) !== false) this.props.onPlanError?.(error);
			this.props.tui.requestRender();
		});
		this.props.tui.requestRender();
	}

	/** The title is deliberately omitted: a long title must not hide the action. */
	private runConfirmedAction(record: SessionRecord, action: () => PickerActionResult): void {
		if (!(this.props.waitForAction?.(record) ?? false)) {
			action();
			return;
		}
		this.executing = true;
		this.props.tui.requestRender();
		let result: PickerActionResult;
		try {
			result = action();
		} catch (error) {
			this.executing = false;
			this.props.onActionError?.(error);
			this.props.tui.requestRender();
			return;
		}
		if (result !== null && typeof result === "object" && typeof (result as PromiseLike<unknown>).then === "function") {
			void Promise.resolve(result)
				.catch((error) => this.props.onActionError?.(error))
				.finally(() => {
					this.executing = false;
					this.props.tui.requestRender();
				});
		} else {
			this.executing = false;
			this.props.tui.requestRender();
		}
	}

	private confirmationPrompt(): string {
		const pending = this.confirming!;
		if (pending.kind === "delete") {
			const shared = pending.shared ? " Shared remote storage: affects other devices; the service may not provide a recycle bin." : "";
			if (pending.sessions !== undefined) return `Delete ${pending.sessions} session${pending.sessions === 1 ? "" : "s"}?${shared} enter confirm · esc/ctrl+c cancel`;
			const scope = pending.children > 0 ? ` this session and ${pending.children} child sessions?` : " this session?";
			return `Delete${scope}${shared} enter confirm · esc/ctrl+c cancel`;
		}
		const { action, children } = pending;
		if (action === "deferred-archive") {
			return "Archive the current session when it closes? enter confirm · esc/ctrl+c cancel";
		}
		const verb = action === "unarchive" ? "Unarchive" : "Archive";
		if (pending.sessions !== undefined) return `${verb} ${pending.sessions} session${pending.sessions === 1 ? "" : "s"}? enter confirm · esc/ctrl+c cancel`;
		const scope = children > 0 ? ` this session and ${children} child sessions?` : " this session?";
		return `${verb}${scope} enter confirm · esc/ctrl+c cancel`;
	}
}
