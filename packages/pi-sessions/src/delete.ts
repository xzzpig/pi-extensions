/**
 * File-level primitives for deleting sessions.
 *
 * Deleting follows the same shape as archiving: a session is not just its
 * JSONL file. Its derived sessions (`parentSession` chain in the same folder)
 * belong to the subtree, its companions live beside it, and the same session
 * may also exist in the archive tree as a twin. All of them go together, or a
 * deleted session would come back as an orphan, a leftover directory, or a
 * row that reappears in the `archived` view.
 *
 * Moves go through the system trash first - the same `trash` CLI pi's own
 * picker tries - and fall back to a permanent `rm`. Everything is best
 * effort: one failure never stops the rest, and it is reported so the caller
 * can show it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";

import type { FileIdentity } from "./fork/file-identity.ts";
import type { MutationScope } from "./fork/mutation-log.ts";
import { deleteSessionFileImpl } from "./fork/delete-with-mutation.ts";

/** The two filesystem operations a delete needs; injectable for tests. */
export interface DeleteOps {
	/** Move every path to the system trash. True only when all of them are gone. */
	trash(paths: string[]): boolean;
	/** Remove one file or directory tree. Throws when it cannot. */
	remove(path: string): void;
}

export interface DeleteOptions {
	deleteScope?: "selected-side" | "local-pair";
	mutation?: MutationScope;
	expectedIdentity?: Pick<FileIdentity, "realPath" | "dev" | "ino">;
	/**
	 * Session files that must not be deleted: typically the session pi is
	 * writing. A protected file anywhere in the subtree refuses the whole
	 * delete instead of leaving a half tree behind.
	 */
	protect?: readonly string[];
	/** Foreign parent keys known ambiguous against the current remote archive. */
	ambiguousForeignParentKeys?: ReadonlySet<string>;
	ops?: Partial<DeleteOps>;
}

export interface DeleteResult {
	/** Paths that are gone, including companions and twins. */
	deleted: string[];
	/** Paths the filesystem refused to remove. */
	failed: string[];
	/** True when a protected file was part of the subtree; nothing was touched. */
	refused: boolean;
}

/** Trash arguments: `--` first, so a file named `-rf.jsonl` is not a flag. */
export function trashArgs(paths: string[]): string[] {
	return ["--", ...paths];
}

/**
 * The real operations. `trash` succeeds when the CLI exits 0 and the paths are
 * really gone (a `trash` that ignores its arguments must not look successful);
 * `remove` is recursive so one call covers files and companion directories.
 */
export function defaultDeleteOps(): DeleteOps {
	return {
		trash(paths: string[]): boolean {
			if (paths.length === 0) return true;
			const result = spawnSync("trash", trashArgs(paths), { encoding: "utf-8" });
			return result.status === 0 && paths.every((path) => !existsSync(path));
		},
		remove(path: string): void {
			rmSync(path, { recursive: true, force: true });
		},
	};
}

/**
 * Delete `file` and its whole subtree, together with the companions and the
 * archive-tree twins of every session in it. Returns what disappeared and what
 * did not; a protected file inside the subtree refuses the delete whole.
 */
export function deleteSessionFile(file: string, options: DeleteOptions = {}): DeleteResult {
	return deleteSessionFileImpl(file, options);
}
