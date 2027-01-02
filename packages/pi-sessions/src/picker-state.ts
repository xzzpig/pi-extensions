/**
 * The UI-agnostic state machine behind the `/sessions` picker.
 *
 * It owns what the picker shows - filter, sort, scope, expanded subtrees, the
 * query and the selected row - and answers the one question the picker asks
 * before archiving: whether the selected session may be moved right now.
 *
 * Selection is tracked by path rather than by index: every keystroke re-filters
 * and re-sorts the rows, and the session the user picked must stay picked for
 * as long as it is still visible. Nothing here touches the filesystem;
 * archiving itself belongs to `archive.ts`.
 */
import { resolve } from "node:path";

import { twinPaths } from "./paths.ts";
import type { OperationKind, SubtreePlan } from "./fork/subtree-plan.ts";
import { PickerRows, selectionKey, type PickerRowsInput } from "./fork/picker-rows.ts";
import {
	descendantCounts,
	descendantRecords,
	type TreeRow,
} from "./sessions.ts";
import type {
	ArchiveFilter,
	ExpansionMode,
	Scope,
	SessionRecord,
	SortMode,
} from "./types.ts";

/** What `ctrl+a` would do to the selected session. */
export type ArchiveAction = "archive" | "deferred-archive" | "unarchive" | "none";

/** What `ctrl+d` would do to the selected session. */
export type DeleteAction = "delete" | "none" | "protected";

/** `cycleSort` order, matching the native session picker. */
const SORT_ORDER: readonly SortMode[] = ["threaded", "recent", "relevance"];

/** `cycleArchiveFilter` order: live sessions, archived ones, both. */
const ARCHIVE_FILTER_ORDER: readonly ArchiveFilter[] = ["active", "archived", "all"];

/** The value after `current`, wrapping at the end. */
function nextIn<T>(values: readonly T[], current: T): T {
	return values[(values.indexOf(current) + 1) % values.length];
}

export class PickerState {
	/** Every loaded record; the archive filter narrows the view, not this list. */
	private records: SessionRecord[];
	private readonly rowCache = new PickerRows();
	/** Resolved path of the session the session manager is writing. */
	private readonly currentPath: string | undefined;
	private readonly planFor: ((record: SessionRecord, kind: OperationKind) => SubtreePlan) | undefined;
	private readonly planForAsync: ((record: SessionRecord, kind: OperationKind) => Promise<SubtreePlan> | undefined) | undefined;
	/** Whether the currently published projection of a record is verified. */
	private readonly isVerified: ((record: SessionRecord) => boolean) | undefined;
	/** Resolved path of the selected row; undefined when nothing is selected. */
	private selectedKey: string | undefined;
	/** Last valid row index, used to clamp when the selected path disappears. */
	private selectedIndex = 0;
	private queryText = "";
	private fullTextValue = false;
	private scopeValue: Scope = "current";
	private sortMode: SortMode = "threaded";
	private archiveFilterValue: ArchiveFilter = "active";
	private namedOnlyValue = false;
	private showPathValue = false;
	/** Global expansion preset; arrows step it, `ctrl+e` overrides one row. */
	private expansionModeValue: ExpansionMode = "collapsed";
	/** Per-row overrides of the preset, keyed by session path. */
	private readonly expandOverrides = new Map<string, boolean>();
	/** True while the owner is streaming a freshly loaded scope. */
	private loadingValue = false;
	private loadingPhaseValue: "live" | "archive" = "live";
	private loadingLoadedValue = 0;
	private loadingTotalValue = 0;

	constructor(records: SessionRecord[], currentFile: string | undefined, _currentCwd: string, planFor?: (record: SessionRecord, kind: OperationKind) => SubtreePlan, planForAsync?: (record: SessionRecord, kind: OperationKind) => Promise<SubtreePlan> | undefined, isVerified?: (record: SessionRecord) => boolean) {
		this.planFor = planFor;
		this.planForAsync = planForAsync;
		this.isVerified = isVerified;
		this.records = records;
		this.currentPath = currentFile === undefined ? undefined : resolve(currentFile);
		this.selectedKey = this.currentPath;
	}

	/** Replace the loaded records, e.g. after archiving refreshed the trees. */
	setRecords(records: SessionRecord[]): void {
		this.records = records;
		this.rowCache.invalidateRecords();
	}

	setQuery(query: string): void {
		const changed = query !== this.queryText || (query === "" && this.fullTextValue);
		this.queryText = query;
		if (!query) this.fullTextValue = false;
		if (changed) this.rowCache.clearAnchor();
	}

	get fullText(): boolean { return this.fullTextValue; }
	toggleFullText(): void { this.fullTextValue = !this.fullTextValue; this.rowCache.clearAnchor(); }

	cycleScope(): void {
		this.scopeValue = this.scopeValue === "current" ? "all" : "current";
		this.rowCache.clearAnchor();
	}

	cycleSort(): void {
		this.sortMode = nextIn(SORT_ORDER, this.sortMode);
		this.rowCache.clearAnchor();
	}

	cycleArchiveFilter(): void {
		this.archiveFilterValue = nextIn(ARCHIVE_FILTER_ORDER, this.archiveFilterValue);
		this.rowCache.clearAnchor();
	}

	/** Start on a given archive filter, e.g. from `/sessions archived`. */
	setArchiveFilter(filter: ArchiveFilter): void {
		this.archiveFilterValue = filter;
		this.rowCache.clearAnchor();
	}

	toggleNamed(): void {
		this.namedOnlyValue = !this.namedOnlyValue;
		this.rowCache.clearAnchor();
	}

	togglePath(): void {
		this.showPathValue = !this.showPathValue;
	}

	/**
	 * Cycle the global expansion preset: collapsed -> children -> all ->
	 * collapsed. This is the single-key `ctrl+e` behavior; per-row overrides are
	 * cleared so the preset applies uniformly.
	 */
	cycleExpansion(): void {
		const modes: readonly ExpansionMode[] = ["collapsed", "children", "all"];
		this.expansionModeValue = modes[(modes.indexOf(this.expansionModeValue) + 1) % modes.length]!;
		this.expandOverrides.clear();
		this.rowCache.invalidateOverrides();
		this.rowCache.clearAnchor();
	}

	/**
	 * Directional preset step, retained for a future two-key preset control.
	 * The picker currently binds only `cycleExpansion` to `ctrl+e`.
	 */
	stepExpansion(delta: number): void {
		const modes: readonly ExpansionMode[] = ["collapsed", "children", "all"];
		const current = modes.indexOf(this.expansionModeValue);
		const next = modes[Math.max(0, Math.min(modes.length - 1, current + delta))];
		if (next === this.expansionModeValue) return;
		this.expansionModeValue = next;
		this.expandOverrides.clear();
		this.rowCache.invalidateOverrides();
		this.rowCache.clearAnchor();
	}

	/**
	 * Set the selected row's expansion directly. The picker has no key bound to
	 * this while dedicated row keys are undecided; the method and overrides stay
	 * so re-enabling is a small change.
	 */
	setSelectedExpanded(expanded: boolean): void {
		const row = this.selectedRow();
		if (row === undefined || row.visibleDescendantCount === 0) return;
		const path = row.record.info.path;
		if (this.isExpanded(path) === expanded) return;
		this.expandOverrides.set(path, expanded);
		this.rowCache.invalidateOverrides();
		this.rowCache.clearAnchor();
	}

	/** Toggle the selected row; retained for a future row key binding. */
	toggleExpand(): void {
		const row = this.selectedRow();
		if (row === undefined || row.visibleDescendantCount === 0) return;
		this.setSelectedExpanded(!this.isExpanded(row.record.info.path));
	}

	/** Clear the list and show the loading line while the owner reloads. */
	beginLoading(): void {
		this.records = [];
		this.rowCache.invalidateRecords();
		this.loadingValue = true;
		this.loadingPhaseValue = "live";
		this.loadingLoadedValue = 0;
		this.loadingTotalValue = 0;
		this.selectedIndex = 0;
	}

	setLoadingProgress(loaded: number, total: number, phase: "live" | "archive"): void {
		this.loadingPhaseValue = phase;
		this.loadingLoadedValue = loaded;
		this.loadingTotalValue = total;
	}

	finishLoading(records: SessionRecord[]): void {
		this.records = records;
		this.rowCache.invalidateRecords();
		this.loadingValue = false;
		this.loadingPhaseValue = "live";
		this.loadingLoadedValue = 0;
		this.loadingTotalValue = 0;
	}

	failLoading(): void {
		this.loadingValue = false;
		this.rowCache.invalidateRecords();
	}

	/** Move the selection by `delta` rows, stopping at the list boundaries. */
	move(delta: number): void {
		this.rowCache.noteUserSelection();
		const rows = this.rows();
		if (rows.length === 0) return;
		const current = rows.findIndex((row) => selectionKey(row.record) === this.selectedKey);
		const next = Math.max(0, Math.min(rows.length - 1, current + delta));
		this.select(rows, next);
	}

	private rowInput(): PickerRowsInput {
		return {
			records: this.records,
			query: this.queryText,
			fullText: this.fullTextValue,
			archiveFilter: this.archiveFilterValue,
			scope: this.scopeValue,
			namedOnly: this.namedOnlyValue,
			sort: this.sortMode,
			expansionMode: this.expansionModeValue,
			expandOverrides: this.expandOverrides,
			isVerified: this.isVerified,
		};
	}

	/**
	 * The rows to render, with the selection re-anchored to the current filter.
	 * While a reload is streaming records, a selected path that has not arrived
	 * yet is kept instead of being clobbered by the first partial batch.
	 */
	rows(): TreeRow[] {
		const input = this.rowInput();
		const rows = this.rowCache.rows(input);
		const selection = this.rowCache.resolveSelection(
			input,
			rows,
			this.selectedKey,
			this.selectedIndex,
			this.loadingValue,
		);
		this.selectedKey = selection.selectedKey;
		this.selectedIndex = selection.selectedIndex;
		return rows;
	}

	selectedRow(): TreeRow | undefined {
		const rows = this.rows();
		return rows.length === 0 ? undefined : rows[this.selectedIndex];
	}

	/** Capture the selected path/identity before a same-range Full reload. */
	captureSelectionAnchor(): void {
		const row = this.selectedRow();
		this.rowCache.captureAnchor(this.rowInput(), row?.record);
	}

	clearSelectionAnchor(): void {
		this.rowCache.clearAnchor();
	}

	/** Any user operation on the current (possibly temporary) row cancels anchoring. */
	noteUserAction(): void {
		this.rowCache.noteUserSelection();
	}

	noteVerificationFailure(record: SessionRecord): void {
		this.rowCache.failAnchor(record);
	}

	/** True for the session file the session manager is still writing. */
	isCurrent(record: SessionRecord): boolean {
		return !record.archiveRef && this.currentPath !== undefined && resolve(record.info.path) === this.currentPath;
	}

	/**
	 * True when `path` names the running session, in either tree: the current
	 * session's archived twin cannot be deleted either, since the delete also
	 * takes the live twin with it.
	 */
	private isCurrentPath(path: string): boolean {
		if (this.currentPath === undefined) return false;
		let twins: string[];
		try { twins = twinPaths(path); } catch { twins = [resolve(path)]; }
		return twins.some((twin) => resolve(twin) === this.currentPath);
	}

	/** True when the running session hangs somewhere below `record`. */
	subtreeContainsCurrent(record: SessionRecord): boolean {
		return descendantRecords(this.records, record).some((child) => this.isCurrentPath(child.info.path));
	}

	/**
	 * What deleting the selected session would do. The running session is never
	 * deleted - pi is still writing it - and a subtree that contains it is
	 * refused whole, so a delete can never leave the live session without its
	 * ancestors halfway through.
	 */
	operationPlan(record: SessionRecord, kind: OperationKind): SubtreePlan | undefined {
		return this.planFor?.(record, kind);
	}

	/** Async plan seam for remote rows; undefined keeps the synchronous local path. */
	operationPlanAsync(record: SessionRecord, kind: OperationKind): Promise<SubtreePlan> | undefined {
		return this.planForAsync?.(record, kind);
	}

	deleteAction(): DeleteAction {
		if (this.loadingValue) return "none";
		const row = this.selectedRow();
		if (row === undefined) return "none";
		const plan = this.operationPlan(row.record, "delete");
		if (plan) {
			if (plan.kind === "ok") return "delete";
			if (plan.kind === "refused" && plan.reason === "protected") return "protected";
			return "none";
		}
		if (this.isCurrentPath(row.record.info.path)) return "none";
		if (this.subtreeContainsCurrent(row.record)) return "protected";
		return "delete";
	}

	/**
	 * Sessions below `record` across every loaded record - not just the rows on
	 * screen. A query, the named filter, the recent sort and a hidden subagent
	 * subtree can all leave rows off screen, so the row's own count cannot
	 * answer how much an archive would move.
	 */
	descendantCount(record: SessionRecord): number {
		return descendantCounts(this.records).get(record) ?? 0;
	}

	/**
	 * What archiving the selected session would do. The current session wins
	 * over the archived flag: moving a file pi is writing is unsafe, so it can
	 * only be deferred to shutdown, or not touched at all once archived.
	 */
	archiveAction(): ArchiveAction {
		if (this.loadingValue) return "none";
		const row = this.selectedRow();
		if (row === undefined) return "none";
		const plan = this.operationPlan(row.record, row.record.archived ? "restore" : "archive");
		if (plan) {
			if (plan.kind === "deferred") return "deferred-archive";
			if (plan.kind === "refused") return "none";
			return row.record.archived ? "unarchive" : "archive";
		}
		if (this.isCurrent(row.record)) return row.record.archived ? "none" : "deferred-archive";
		return row.record.archived ? "unarchive" : "archive";
	}

	/** True when the row at `path` has its children rendered. */
	isExpanded(path: string): boolean {
		return this.rowCache.isExpanded(this.rowInput(), path);
	}

	get expansionMode(): ExpansionMode {
		return this.expansionModeValue;
	}

	get loading(): boolean {
		return this.loadingValue;
	}

	get loadingPhase(): "live" | "archive" {
		return this.loadingPhaseValue;
	}

	get loadingLoaded(): number {
		return this.loadingLoadedValue;
	}

	get loadingTotal(): number {
		return this.loadingTotalValue;
	}

	get scope(): Scope {
		return this.scopeValue;
	}

	get sort(): SortMode {
		return this.sortMode;
	}

	get archiveFilter(): ArchiveFilter {
		return this.archiveFilterValue;
	}

	get namedOnly(): boolean {
		return this.namedOnlyValue;
	}

	get showPath(): boolean {
		return this.showPathValue;
	}

	get query(): string {
		return this.queryText;
	}

	/** Live and archived totals over everything loaded, not just visible rows. */
	get counts(): { active: number; archived: number } {
		let archived = 0;
		for (const record of this.records) if (record.archived) archived++;
		return { active: this.records.length - archived, archived };
	}

	/** Make row `index` of `rows` the selection, remembering path and index. */
	private select(rows: TreeRow[], index: number): void {
		const row = rows[index];
		this.selectedKey = selectionKey(row.record);
		this.selectedIndex = index;
	}
}
