/**
 * The `/sessions` command: load this folder's sessions, let the user pick one,
 * resume it, and archive or unarchive a session from the picker.
 *
 * Picking uses the terminal picker (`picker.ts`) in TUI mode and a plain
 * `ctx.ui.select` list in every other mode. Resuming is shared by both paths:
 * an archived session is moved back into the live tree first - pi only opens
 * session files from its own sessions root - and only then is the switch
 * requested.
 *
 * Archiving moves a session and its whole subtree. The session pi is still
 * writing cannot be moved, so archiving it only records a pending archive that
 * the shutdown hook completes.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import { deleteSessionFile, type DeleteResult } from "./delete.ts";
import {
	displayTitle,
	relativeTime,
	sessionsRoot,
	twinPaths,
	underRoot,
} from "./paths.ts";
import { beginMutation, type MutationResult } from "./fork/mutation-log.ts";
import { assertDistinctSessionRoots } from "./fork/session-catalog.ts";
import { hostCapabilities } from "./fork/host-capabilities.ts";
import { fileIdentity, managedSessionPath, regularSession, sameFile, twinInTree } from "./fork/file-identity.ts";
import { forgetScanCache } from "./fork/lite-session-info.ts";
import { activeDeleteCheck, availableFileRecord } from "./fork/storage/file-interaction.ts";
import { deleteArchivedSelection } from "./fork/archive-entry.ts";
import { toggleSelection } from "./fork/remote-operations.ts";
import { ArchiveConfigError } from "./fork/storage/config.ts";
import type { InteractiveCheck } from "./fork/storage/remote-companion-check.ts";
import { resume } from "./fork/resume.ts";
import { pickInTui } from "./fork/pick-in-tui.ts";
import {
	filterRecords,
	loadSessions,
} from "./sessions.ts";
import { setPending } from "./state.ts";
import type {
	ArchiveFilter,
	SessionRecord,
} from "./types.ts";

/** Shown in a select label when the session header carries no working directory. */
const UNKNOWN_CWD = "(unknown cwd)";

/** Archive filters the `/sessions` argument accepts. */
const ARCHIVE_FILTERS: readonly ArchiveFilter[] = ["active", "archived", "all"];

/** Parse the `/sessions` argument: an archive filter, or undefined for none. */
export function parseFilterArg(arg: string): ArchiveFilter | undefined {
	const value = arg.trim().toLowerCase();
	return ARCHIVE_FILTERS.find((filter) => filter === value);
}

export function sourcesForFilter(filter: ArchiveFilter | undefined): readonly ("live" | "archive")[] {
	if (filter === "active") return ["live"];
	if (filter === "archived") return ["archive"];
	return ["live", "archive"];
}

/**
 * One line describing a session in the non-TUI list. It shows the archive date
 * (which falls back to the last activity for live sessions) and the working
 * directory, so two sessions with the same title still read differently. The
 * archived marker is appended rather than joined so it reads as a tag after
 * the location.
 */
export function formatOption(record: SessionRecord): string {
	const { info } = record;
	const cwd = info.cwd || UNKNOWN_CWD;
	const label = `${displayTitle(info)} · ${relativeTime(record.archiveDate)} · ${cwd}`;
	return record.archived ? `${label} [archived]` : label;
}

/**
 * The context archive actions need. A `Pick` rather than the full command
 * context, so the `archive_session` tool can hand in its own context, which
 * shares these members without being an `ExtensionCommandContext`.
 */
export type SessionCtx = Pick<ExtensionCommandContext, "sessionManager" | "ui" | "cwd">;

/**
 * Archive a live session - or restore an archived one - together with its
 * whole subtree. The session pi is still writing cannot be moved: archiving it
 * only records a pending archive for shutdown, reported as `deferred`. It is
 * passed as `protect` to both moves, so a selected ancestor is archived
 * without taking the live session down with it.
 *
 * Every failure is notified and turns into an empty result, so the picker
 * keeps running and simply reloads the unchanged trees.
 */
export async function toggleArchive(
	pi: ExtensionAPI,
	ctx: SessionCtx,
	record: SessionRecord,
	onMutation?: (result: MutationResult) => void,
	interactive?: InteractiveCheck,
): Promise<{ moved: string[]; deferred: boolean }> {
	const mutation = beginMutation();
	let moved: string[] = [];
	let deferred = false;
	let failure: unknown;
	let pendingFailures: string[] = [];
	let detail: MutationResult;
	try {
		const result = await toggleSelection(ctx, record, mutation, () => deferArchive(pi, ctx, record.archiveTarget), interactive);
		moved = result.moved;
		deferred = result.deferred;
		if ("failure" in result) failure = result.failure;
		pendingFailures = result.pendingFailures ?? [];
	} catch (error) { failure = error; }
	finally {
		detail = mutation.endMutation();
		forgetScanCache(detail.touched);
		onMutation?.(detail);
	}
	if (pendingFailures.length > 0) {
		ctx.ui.notify(
			`${record.archived ? "Restored" : "Archived"} ${moved.length} session${moved.length === 1 ? "" : "s"}; pending archive marker cleanup failed for: ${pendingFailures.join(", ")}${failure ? `; ${errorMessage(failure)}` : ""}`,
			"warning",
		);
	} else if (moved.length && (failure !== undefined || detail.partial || detail.refusal || detail.conflicts.length)) {
		const reason = detail.conflicts.length ? "continuation conflict" : detail.refusal === "invalid-destination" ? "invalid session destination" : detail.refusal === "protected" ? "protected file" : failure !== undefined ? errorMessage(failure) : "partial failure";
		ctx.ui.notify(`${record.archived ? "Restored" : "Archived"} ${moved.length} sessions; some sessions could not be moved due to ${reason}`, "warning");
	} else if (failure !== undefined && detail.performed && detail.partial) ctx.ui.notify(`Failed to ${record.archived ? "restore" : "archive"} session after partial changes: ${errorMessage(failure)}`, "warning");
	else if (failure !== undefined) ctx.ui.notify(`Failed to ${record.archived ? "restore" : "archive"} session: ${errorMessage(failure)}`, "error");
	else if (detail.refusal === "invalid-destination") ctx.ui.notify(hostCapabilities().jsonl ? "Invalid session destination" : "Safe session discovery is unavailable on this host", "warning");
	else if (detail.refusal === "protected") ctx.ui.notify("A protected file cannot be moved", "warning");
	else if (detail.refusal === "current") ctx.ui.notify("The current session cannot be moved", "warning");
	else if (detail.partial || detail.conflicts.length) ctx.ui.notify(`${record.archived ? "Restored" : "Archived"} ${moved.length} sessions; some sessions could not be moved${detail.conflicts.length ? " due to a continuation conflict" : ""}`, "warning");
	else if (!deferred && moved.length === 0) ctx.ui.notify(record.archived ? "A live copy already exists" : "Nothing was archived", "warning");
	else if (!deferred && record.archived) ctx.ui.notify(`Restored ${moved.length} sessions`, "info");
	else if (!deferred) {
		const children = moved.length - 1;
		const suffix = children > 0 ? ` (+${children} child sessions)` : "";
		ctx.ui.notify(`Archived ${displayTitle(record.info)}${suffix}`, "info");
	}
	return { moved, deferred };
}

/**
 * Record an archive request for the session pi is running now; the shutdown
 * hook moves the file once pi is done writing it. A session without a file or
 * an id cannot be recorded and is reported instead, and so is a session whose
 * file lives outside `sessions/` (a custom `--session-dir`): the archive move
 * could never run for it, so arming a pending entry would only mislead.
 */
export function deferArchive(_pi: ExtensionAPI, ctx: SessionCtx, target?:SessionRecord["archiveTarget"]): boolean {
	try { if (!target) assertDistinctSessionRoots(); } catch (error) {
		ctx.ui.notify(error instanceof ArchiveConfigError ? "Invalid archive configuration (PI_SESSIONS_ARCHIVE_DIR)" : "Session roots overlap", "warning");
		return false;
	}
	const currentFile = ctx.sessionManager.getSessionFile();
	const id = ctx.sessionManager.getSessionId();
	if (!currentFile || !id) {
		ctx.ui.notify("No current session to archive yet", "warning");
		return false;
	}
	const file = managedSessionPath(currentFile, sessionsRoot());
	if (!file || underRoot(sessionsRoot(), file) === undefined) {
		ctx.ui.notify("This session lives outside the sessions directory and cannot be archived", "warning");
		return false;
	}
	if (!regularSession(file, sessionsRoot()) && twinInTree(file, sessionsRoot()).kind !== "missing") { ctx.ui.notify("Invalid session destination", "warning"); return false; }
	setPending(id, { path: file, cwd: ctx.cwd, requestedAt: new Date().toISOString() });
	ctx.ui.notify("Session will be archived when it closes", "info");
	return true;
}

/**
 * The path to hand to `switchSession` and the live files a restore moved.
 *
 * A live session resumes in place. An archived one has to go back under the
 * live sessions root first: when its twin is already there (pi kept writing to
 * the live path after the archive) that copy wins and nothing moves; otherwise
 * the whole archive subtree is restored. `protect` names the session pi is
 * still writing, so selecting its archived copy never moves that file. When
 * the restore moved nothing and the live path still does not exist, `target`
 * is that missing live path so the caller can warn instead of switching to a
 * file that is not there.
 */
export { inspectResumeTarget, resolveResumeTarget } from "./fork/command-operations.ts";

/**
 * Switch to `record`, restoring it first when it is archived. A missing file
 * is reported instead: pi cannot open a session that is not there, and the
 * picker may be showing a record whose file was moved behind its back. A
 * failure to move or open the file is reported too, so it never surfaces as
 * the host's command error.
 */
/** A thrown value's message, for a one-line notification. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function capturedPaths(record: SessionRecord): string[] {
	if (record.archiveRef || record.observation !== undefined) return [];
	const source = fileIdentity(record.info.path);
	if (!source) return [];
	let twins: string[] = [source.realPath];
	try { twins = twinPaths(source.realPath); } catch { /* remote archive has no local twin */ }
	return [...new Set([source.realPath, ...twins.map((path) => fileIdentity(path)?.realPath).filter((path): path is string => path !== undefined)])];
}

export function publishedIdentityMatches(record: SessionRecord): boolean {
	const expected = (record as SessionRecord & { physicalIdentity?: { realPath: string; dev: number; ino: number } }).physicalIdentity;
	if (!expected) return true;
	const actual = fileIdentity(record.info.path);
	return actual !== undefined && actual.realPath === expected.realPath && actual.dev === expected.dev && actual.ino === expected.ino;
}

/**
 * Rename a session from the picker. The session pi is running has to go
 * through `pi.setSessionName`, which also refreshes the footer; every other
 * one, archived included, gets a `session_info` entry in its own file.
 */
export { renameSession } from "./fork/command-operations.ts";

/**
 * Delete a session and its whole subtree from the picker. The running session
 * is passed as `protect`, so a delete that raced a selection change cannot take
 * the file pi is still writing. The count in the notice is the sessions, not
 * every companion file that went with them.
 */
export function deleteSession(ctx: SessionCtx, record: SessionRecord & {archiveBackend?: undefined; archiveTarget?: undefined}, onMutation?: (result: MutationResult) => void): DeleteResult;
export function deleteSession(ctx: SessionCtx, record: SessionRecord, onMutation?: (result: MutationResult) => void): DeleteResult | Promise<DeleteResult>;
export function deleteSession(ctx: SessionCtx, record: SessionRecord, onMutation?: (result: MutationResult) => void): DeleteResult | Promise<DeleteResult> {
	if (record.archiveBackend && !record.archiveBackend.deleteSync) return deleteArchivedSelection(ctx, record, onMutation);
	const check = activeDeleteCheck(record);
	if (!check) return deleteChecked(ctx, record, onMutation);
	return check.then(keys => deleteChecked(ctx, record, onMutation, keys), error => {
		ctx.ui.notify(`Failed to check session delete: ${errorMessage(error)}`, "error");
		return { deleted: [], failed: [], refused: true };
	});
}

function deleteChecked(ctx: SessionCtx, record: SessionRecord, onMutation?: (result: MutationResult) => void, ambiguousForeignParentKeys?: ReadonlySet<string>): DeleteResult {
	const currentFile = ctx.sessionManager.getSessionFile();
	const mutation = beginMutation();
	let result: DeleteResult = { deleted: [], failed: [], refused: false };
	let failure: unknown;
	let detail: MutationResult;
	try {
		if (record.archiveBackend?.deleteSync) {
			result = record.archiveBackend.deleteSync(record, { mutation, protect: currentFile ? [currentFile] : [] }, deleteSessionFile);
		} else if (!publishedIdentityMatches(record) || !availableFileRecord(record)) {
			mutation.refuse("invalid-destination");
			result = { deleted: [], failed: [], refused: true };
		} else if (currentFile !== undefined && sameFile(record.info.path, currentFile)) {
			mutation.refuse("current");
			result = { deleted: [], failed: [], refused: true };
		} else {
			result = deleteSessionFile(record.info.path, { deleteScope: record.archiveTarget?.descriptor.capabilities.deleteScope, protect: currentFile === undefined ? [] : [currentFile], mutation, expectedIdentity: record.physicalIdentity, ambiguousForeignParentKeys });
		}
	} catch (error) {
		mutation.markPartial();
		failure = error;
	} finally {
		detail = mutation.endMutation();
		forgetScanCache(detail.touched);
		onMutation?.(detail);
	}
	if (failure !== undefined) ctx.ui.notify(`Failed to delete session: ${errorMessage(failure)}`, "error");
	else if (detail.refusal || result.refused) {
		const reason = detail.refusal === "invalid-destination" ? (hostCapabilities().jsonl ? "Invalid session destination" : "Safe session discovery is unavailable on this host") : detail.refusal === "protected" ? "A protected file cannot be deleted" : "Cannot delete the currently active session";
		const count = detail.successfulSessions.length;
		ctx.ui.notify(count ? `Deleted ${count} session${count === 1 ? "" : "s"}; ${reason}` : reason, "warning");
	}
	else {
		const count = detail.successfulSessions.length;
		const failed = result.failed.length > 0 ? ` (${result.failed.length} failed)` : "";
		ctx.ui.notify(`Deleted ${count} session${count === 1 ? "" : "s"}${failed}`, "info");
	}
	return result;
}

/**
 * The flat list for modes without custom components. Numbered labels keep two
 * sessions with the same title apart: `select` only hands back the label, so
 * the number - not the text - is what maps back to the record.
 */
async function pickWithSelect(
	ctx: ExtensionCommandContext,
	records: SessionRecord[],
	filter: ArchiveFilter | undefined,
): Promise<SessionRecord | undefined> {
	// There is no `ctrl+t` here, so archived sessions stay listed unless the
	// argument asks for one archive state only.
	const visible = filterRecords(records, { archiveFilter: filter ?? "all" });
	if (visible.length === 0) {
		ctx.ui.notify("No sessions match the current filter", "info");
		return undefined;
	}
	const byLabel = new Map<string, SessionRecord>();
	const labels = visible.map((record, index) => {
		const label = `${index + 1}. ${formatOption(record)}`;
		byLabel.set(label, record);
		return label;
	});
	const choice = await ctx.ui.select("Resume session", labels);
	return choice === undefined ? undefined : byLabel.get(choice);
}

/**
 * `/sessions [active|archived|all]`: browse, resume and archive sessions. The
 * argument only picks the starting archive filter; the picker can still change
 * it.
 */
export async function runSessions(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string): Promise<void> {
	const filter = parseFilterArg(args);
	let chosen: SessionRecord | null | undefined;
	if (ctx.mode === "tui") {
		chosen = await pickInTui(pi, ctx, [], filter);
	} else {
		const sources = sourcesForFilter(filter);
		let records: SessionRecord[];
		const warnings: string[] = [];
		try { records = await loadSessions("current", ctx.cwd, { sources, archiveFilter: filter, onWarning: (message) => { warnings.push(message); ctx.ui.notify(message, "warning"); } }); }
		catch (error) { ctx.ui.notify(`Failed to load sessions: ${errorMessage(error)}`, "error"); return; }
		if (records.length === 0) {
			if (warnings.length === 0) ctx.ui.notify("No sessions found", "info");
			return;
		}
		chosen = await pickWithSelect(ctx, records, filter);
	}
	if (chosen === undefined || chosen === null) return;
	if (chosen.actionable === false) {
		const filename = chosen.info.path.split(/[\\/]/).pop() ?? chosen.info.path;
		ctx.ui.notify(`Cannot open ${filename}: ${chosen.observation?.error ?? "Remote session is unavailable"}`, "warning");
		return;
	}
	await resume(ctx, chosen, undefined, ctx.mode === "tui");
}
