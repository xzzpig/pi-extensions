/**
 * The pi-sessions extension entry point.
 *
 * `/sessions` browses, resumes and archives sessions; `/archive` and the
 * `archive_session` tool defer archiving the session pi is running now. The
 * running session's file cannot be moved while pi still writes it, so a
 * deferred archive is only completed by the `session_shutdown` hook - and not
 * when the shutdown is a reload or a switch to the same file.
 */
import { existsSync } from "node:fs";

import type {
	ExtensionAPI,
	ExtensionContext,
	SessionShutdownEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { runArchiveWithResult } from "./archive.ts";
import { deferArchive, runSessions } from "./commands.ts";
import { batchCommand } from "./fork/batch-archive/command.ts";
import { registerMove } from "./fork/move/command.ts";
import { runUndo } from "./undo.ts";
import { archiveRoot, isArchived, sessionsRoot } from "./paths.ts";
import { clearPending, readPending } from "./state.ts";
import { assertDistinctSessionRoots } from "./fork/session-catalog.ts";
import { ArchiveConfigError, CrossDeviceArchiveError } from "./fork/storage/config.ts";
import { reportShutdownFailure } from "./fork/shutdown-failure.ts";
import { managedSessionPath, sameFile } from "./fork/file-identity.ts";
import { publishMutation } from "./fork/mutation-events.ts";
import {
	archivePendingSessionToRemote,
	isLocallyArchivedSession,
	remoteShutdownLocation,
} from "./fork/remote-shutdown.ts";

/** A thrown value's message, for a one-line notification. */
function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Forget a deferred archive whose session is already archived: the request was
 * completed by an earlier shutdown, or the session was archived from the
 * picker. A live session keeps its pending entry armed for shutdown.
 */
function sessionStart(ctx: ExtensionContext): void {
	const id = ctx.sessionManager.getSessionId();
	if (!readPending()[id]) return;
	try { assertDistinctSessionRoots(); } catch (error) {
		ctx.ui.notify(
			error instanceof ArchiveConfigError
				? "Invalid archive configuration (PI_SESSIONS_ARCHIVE_DIR)"
				: "Session roots overlap",
			"warning",
		);
		return;
	}
	const file = ctx.sessionManager.getSessionFile();
	if (file !== undefined && isLocallyArchivedSession(file)) clearPending(id);
}

/**
 * Complete a deferred archive. A reload keeps the file where it is: pi is
 * about to reopen the same session, so moving it would lose the session the
 * user is in. A switch whose target is the current file does not move it
 * either, and a switch to a derived session - `/fork` and resuming a child
 * both write the new session as a child of this one - protects that target:
 * pi is about to append to it, so moving it would leave a headerless file.
 * A file that is already archived or gone only needs its pending entry
 * dropped; a failure to move is notified and leaves the request pending.
 */
function sessionShutdown(pi: ExtensionAPI, event: SessionShutdownEvent, ctx: ExtensionContext): Promise<void> | void {
	try { assertDistinctSessionRoots(); } catch (error) {
		const configurationError = error instanceof ArchiveConfigError;
		const message = configurationError ? "Archive failed: invalid archive configuration (PI_SESSIONS_ARCHIVE_DIR)" : "Session roots overlap";
		reportShutdownFailure(ctx, event, message, "warning", {
			stderrOnQuit: configurationError,
		});
		return;
	}
	const id = ctx.sessionManager.getSessionId();
	if (!readPending()[id]) return;
	if (event.reason === "reload") return;
	const file = ctx.sessionManager.getSessionFile();
	if (!file || (event.targetSessionFile !== undefined && sameFile(event.targetSessionFile, file))) return;
	const remoteLocation = remoteShutdownLocation();
	if (remoteLocation !== undefined)
		return archivePendingSessionToRemote(pi, event, ctx, id, file, remoteLocation);
	if (isArchived(file) || managedSessionPath(file, archiveRoot()) !== undefined || !existsSync(file)) {
		clearPending(id);
		return;
	}
	const managed = managedSessionPath(file, sessionsRoot());
	if (!managed) { ctx.ui.notify("Invalid session destination", "warning"); return; }
	const result = runArchiveWithResult(managed, {
		name: pi.getSessionName(), pendingKey: id,
			protect: event.targetSessionFile === undefined ? [] : [event.targetSessionFile],
		});
	publishMutation(result.mutationResult);
	const crossDeviceFailure = result.error instanceof CrossDeviceArchiveError;
	if (result.mutationResult.conflicts.length) {
		reportShutdownFailure(ctx, event, "Archive continuation conflict; session files were retained for manual repair", "warning");
	} else if (result.error && result.mutationResult.performed && result.mutationResult.partial) {
		reportShutdownFailure(ctx, event, `Archive failed after partial changes: ${errorMessage(result.error)}`, "warning", { stderrOnQuit: crossDeviceFailure });
	} else if (result.error) {
		reportShutdownFailure(ctx, event, `Archive failed: ${errorMessage(result.error)}`, "error", { stderrOnQuit: crossDeviceFailure });
	} else if (result.mutationResult.refusal) {
		const reason = result.mutationResult.refusal === "invalid-destination" ? "Invalid session destination" : result.mutationResult.refusal === "protected" ? "A protected file cannot be archived" : result.mutationResult.refusal;
		reportShutdownFailure(ctx, event, `Archive failed: ${reason}`, "warning");
	}
}

export default function piSessions(pi: ExtensionAPI): void {
	registerMove(pi);
	pi.registerCommand("sessions", {
		description: "Browse and resume sessions, including archived ones",
		handler: (args, ctx) => runSessions(pi, ctx, args),
	});
	pi.registerCommand("archive", {
		description: "Archive the current session when it closes",
		handler: async (args, ctx) => { if (args?.trim()) return batchCommand(ctx, args); deferArchive(pi, ctx); },
	});
	pi.registerCommand("undo", {
		description: "Rewind to just before your last message, without creating a fork",
		handler: (_args, ctx) => runUndo(ctx),
	});
	pi.registerTool({
		name: "archive_session",
		label: "Archive Session",
		description: "Archive the current session when it closes. Use when the user says work is complete.",
		parameters: Type.Object({}),
		execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
			const deferred = deferArchive(pi, ctx);
			return {
				content: [{ type: "text", text: deferred ? "Session will be archived when it closes" : "Session was not scheduled for archiving" }],
				details: undefined,
			};
		},
	});
	pi.on("session_start", (_event: SessionStartEvent, ctx) => sessionStart(ctx));
	pi.on("session_shutdown", (event, ctx) => sessionShutdown(pi, event, ctx));
}
