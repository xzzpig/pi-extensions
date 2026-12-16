/**
 * File-level primitives for archiving sessions.
 *
 * A session owns more than its JSONL file: subagent runs and forks live in a
 * sibling directory, agent-browser keeps screenshots per session id, and
 * subagent artifacts are grouped by run. These helpers find and move those
 * companions, fold a late tail back into an archived file, strip the legacy
 * archive tag, and discover derived sessions by their parent chain.
 *
 * Moves are best effort: one failing companion never aborts the rest.
 * `archiveSessionFile` and `restoreSessionFile` compose these primitives into
 * the whole-tree moves the commands, tool and hooks use.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

import { archiveRoot, hasArchiveTag, isArchived, sessionsRoot, stripArchiveTag, twinPaths, underRoot } from "./paths.ts";
import { archiveSessionFileImpl, runArchiveWithResultImpl, restoreSessionFileImpl } from "./fork/archive-with-mutation.ts";
import { readSafeHeader as readHeader } from "./fork/safe-header.ts";
import { assertDistinctSessionRoots, verifiedDirectoryEntries } from "./fork/session-catalog.ts";
import { fileIdentity, matchesIdentity, regularSession, sameFile, sameProspectiveFile, twinInTree, type FileIdentity } from "./fork/file-identity.ts";
import { isSessionName } from "./fork/lite-session-info.ts";
import { captureCompanionIdentities, moveCompanionSafely, safeCompanions, type CompanionIdentity } from "./fork/companions.ts";
import { physicalTwinCandidates } from "./fork/physical-twins.ts";
import { parentCandidatePaths, matchesParentCandidate, matchesManagedRelativeKey } from "./fork/parent-candidates.ts";
import { localManagedRoots, parseRelativeParentKey } from "./fork/relative-parent.ts";
import type { ContinuationOps } from "./fork/continuation.ts";
import { guardedContinuation } from "./fork/guarded-continuation.ts";
import type { MutationScope, MutationResult } from "./fork/mutation-log.ts";
import { writeFileAtomic } from "./fork/atomic-write.ts";
import { readSafeSessionFile } from "./fork/safe-read.ts";
import { noteGuard } from "./fork/guard-probe.ts";
import { crossDeviceError, isExdev } from "./fork/storage/config.ts";

function localTreeFor(file: string): { root: string; tree: "live" | "archive" } | undefined {
	return localManagedRoots().find((entry) => underRoot(entry.root, file) !== undefined);
}

/** Discover companions through the fork's descriptor-bound reader. */
export function findCompanions(dir: string, file: string): string[] {
	const root = localTreeFor(dir)?.root ?? dir;
	return (safeCompanions(dir, file, root) ?? []).map((path) => relative(dir, path));
}

/** Best effort: a companion whose destination already exists stays where it is. */
export function moveCompanions(fromDir: string, toDir: string, file: string, validated?: readonly string[], mutation?: MutationScope, approved?: Map<string, CompanionIdentity>, sourceRoot?: string): void {
	const entries = validated?.map((path) => relative(fromDir, path)) ?? findCompanions(fromDir, file);
	const identities = approved ?? captureCompanionIdentities(entries.map((rel) => join(fromDir, rel)));
	for (const rel of entries) {
		const target = join(toDir, rel);
		if (existsSync(target)) continue;
		try {
			noteGuard({ kind: "companion-before-move", path: join(fromDir, rel), target });
			assertDistinctSessionRoots();
			if (!moveCompanionSafely(join(fromDir, rel), fromDir, toDir, sourceRoot ?? (localTreeFor(fromDir)?.root ?? sessionsRoot()), localTreeFor(target)?.root ?? sessionsRoot(), identities)) { mutation?.markPartial(); continue; }
			mutation?.recordTouched(join(fromDir, rel));
			mutation?.recordTouched(target);
		} catch (error) {
			mutation?.markPartial();
			if (isExdev(error)) throw crossDeviceError(error);
		}
	}
}

/**
 * A headerless file at the live path is the tail pi kept writing after an
 * earlier move: append it to the archived copy when all its entries chain onto it.
 */
export function appendIfContinuation(fragment: string, archived: string): boolean {
	return guardedContinuation(fragment, archived);
}

/**
 * Strip one or more leading [ARCHIVE] tags from the last session_info name,
 * editing the file in place (temp file + rename so a crash cannot truncate
 * it). Restoring needs this: a restored file that keeps the tag would be
 * re-archived on its next close by the self-heal logic. Names without the tag
 * are left byte for byte alone. Best effort; the move already succeeded.
 */
export function stripLegacyTag(file: string, expected?: FileIdentity, onRewrite?: (identity: FileIdentity) => void): void {
	try {
		const lines = (expected ? readSafeSessionFile(file, expected) : readFileSync(file, "utf8")).split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i];
			if (!line.includes('"type":"session_info"')) continue;
			const match = line.match(/"name":"((?:[^"\\]|\\.)*)"/);
			if (!match) return;
			const decoded = JSON.parse(`"${match[1]}"`);
			if (!hasArchiveTag(decoded)) return;
			const stripped = JSON.stringify(stripArchiveTag(decoded)).slice(1, -1);
			lines[i] = line.replace(`"name":"${match[1]}"`, `"name":"${stripped}"`);
			const written = writeFileAtomic(file, lines.join("\n"), expected);
			onRewrite?.(written);
			return;
		}
	} catch {
		// best effort: a malformed file must not abort the surrounding operation
	}
}

/**
 * Session files in `dir` whose header names `rootFile` or one of its
 * descendants as their `parentSession`, walking the chain breadth first.
 * Parent headers may point at either the live or archived path of a file,
 * so twin paths are compared as well.
 */
export function descendantFiles(
  dir: string,
  rootFile: string,
  ambiguousForeignParentKeys: ReadonlySet<string> = new Set(),
): string[] {
	const parents = new Map<string, string | undefined>();
	const root = localTreeFor(rootFile)?.root;
	if (!root) throw new Error("Session root unavailable");
	const identity = fileIdentity(rootFile);
	if (!identity) throw new Error("Session identity unavailable");
	for (const entry of verifiedDirectoryEntries(dir, root)) {
		if (!matchesIdentity(rootFile, identity)) throw new Error("Session identity changed");
		const name = entry.name;
		if (!isSessionName(name)) continue;
		const file = join(dir, name);
		if (!regularSession(file, root)) continue;
		parents.set(file, readHeader(file)?.parentSession);
		if (!matchesIdentity(rootFile, identity)) throw new Error("Session identity changed");
	}
	const seen = new Set<string>([resolve(rootFile)]);
	const result: string[] = [];
	const queue = [rootFile];
	while (queue.length > 0) {
		if (!matchesIdentity(rootFile, identity)) throw new Error("Session identity changed");
		const current = queue.shift()!;
		const keys = new Set(parentCandidatePaths(current));
      for (const [path, parent] of parents) {
        if (!matchesIdentity(rootFile, identity)) throw new Error("Session identity changed");
        if (!parent || seen.has(resolve(path))) continue;
        const relativeParent = parseRelativeParentKey(parent);
        if (
          relativeParent &&
          ambiguousForeignParentKeys.has(relativeParent.key) &&
          localTreeFor(parent) === undefined
        )
          continue;
        if (!matchesParentCandidate(parent, keys)) continue;
			seen.add(resolve(path));
			result.push(path);
			queue.push(path);
		}
	}
	return result;
}

export interface ArchiveOptions {
	mutation?: MutationScope;
	pendingKey?: string;
	continuationOps?: ContinuationOps;
	expectedIdentity?: Pick<FileIdentity, "realPath" | "dev" | "ino">;
	name?: string;
	now?: Date;
	/**
	 * Session files that must not move: the session pi is still writing, or a
	 * shutdown's target session. A protected file inside the selected subtree
	 * stays where it is, companions included, and so does everything below it.
	 * A protected ancestor does not veto the move: the user explicitly selected
	 * this subtree.
	 */
	protect?: readonly string[];
}

export interface RestoreOptions {
	mutation?: MutationScope;
	expectedIdentity?: Pick<FileIdentity, "realPath" | "dev" | "ino">;
	onRootRestored?: (identity: FileIdentity) => void;
	/**
	 * Live session files that must not move, e.g. the current session. As with
	 * `ArchiveOptions.protect`, only protection inside the selected subtree
	 * blocks a file.
	 */
	protect?: readonly string[];
}

/**
 * Resolved keys of the files a move must leave alone, twins included: a
 * protected live file can be targeted through its archived copy and vice
 * versa, and either path names the same session.
 */
export function protectedKeys(protect: readonly string[] | undefined): Set<string> {
	const keys = new Set<string>();
	for (const path of protect ?? []) {
		for (const twin of physicalTwinCandidates(path)) keys.add(resolve(twin));
		let twins: string[];
		try { twins = twinPaths(path); } catch { twins = [resolve(path)]; }
		for (const twin of twins) {
			const root = localTreeFor(twin)?.root ?? sessionsRoot();
			if (twinInTree(twin, root).kind === "missing") keys.add(resolve(twin));
		}
	}
	return keys;
}

/**
 * The files of a move that may actually move. `files` is the selected root
 * followed by its discovered descendants. A protected file that lies inside
 * that subtree is dropped together with its own descendants: sweeping them up
 * would move the session pi is still writing, or the fork it is about to
 * write. A protected ancestor - typically the current session while the user
 * archives one of its children - blocks nothing: the root was selected
 * explicitly, and a directly protected root is rejected before this filter
 * runs.
 */
export function movableFiles(files: string[], _dir: string, keys: ReadonlySet<string>): string[] {
	if (keys.size === 0) return files;
	const [root, ...descendants] = files;
	const localArchiveAvailable = localManagedRoots().some((entry) => entry.tree === "archive");
	const blocked = new Set<string>();
	for (const key of keys) {
		const matched = descendants.filter((file) => {
			if (sameFile(file, key) || matchesManagedRelativeKey(file, key)) return true;
			if (!localArchiveAvailable) return false;
			const destination = join(isArchived(file) ? sessionsRoot() : archiveRoot(), basename(realpathSync(dirname(file))), basename(file));
			return [destination, ...twinPaths(file)].some((twin) => sameFile(twin, key) || sameProspectiveFile(twin, key));
		});
		const queue = [...matched];
		while (queue.length > 0) {
			const current = queue.shift()!;
			if (blocked.has(resolve(current))) continue;
			blocked.add(resolve(current));
			const parentPaths = new Set(parentCandidatePaths(current));
			for (const child of descendants) {
				const parent = readHeader(child)?.parentSession;
				if (parent && matchesParentCandidate(parent, parentPaths) && !blocked.has(resolve(child))) queue.push(child);
			}
		}
	}
	if (blocked.size === 0) return files;
	return [root, ...descendants.filter((file) => !blocked.has(resolve(file)))];
}

export function archiveSessionFile(file: string, options: ArchiveOptions = {}): string[] {
	return archiveSessionFileImpl(file, options);
}

export function runArchiveWithResult(file: string, options: Omit<ArchiveOptions, "mutation"> = {}): { moved: string[]; mutationResult: MutationResult; error?: unknown } {
	return runArchiveWithResultImpl(file, options);
}

export function restoreSessionFile(file: string, options: RestoreOptions = {}): string[] {
	return restoreSessionFileImpl(file, options);
}
