/**
 * Types shared by the loader, the search and the picker.
 *
 * They live here rather than beside their main consumer (`sessions.ts`) so
 * `search.ts` and `sessions.ts` can both use them without importing each
 * other.
 */
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import type { RcloneArchiveLocation } from "./fork/storage/config.ts";
import type {
  RemoteSessionLayout,
  RemoteSummary,
} from "./fork/storage/remote.ts";

/** Remote archive facts attached to catalog rows backed by an rclone location. */
export interface RemoteSessionRef {
  location: RcloneArchiveLocation;
  layout: RemoteSessionLayout;
  summary?: RemoteSummary;
  error?: string;
  jsonl?: { size?: number; modTime?: string; version?: string };
  summaryFile?: { size?: number; modTime?: string; version?: string };
}

/** Which sessions the picker loads: this working directory or every one. */
export type Scope = "current" | "all";

/**
 * How matched sessions are ordered:
 * - `threaded` nests child sessions under their parent and otherwise ranks by relevance,
 * - `recent` keeps the newest first,
 * - `relevance` ranks by name, then message text, then fuzzy match.
 */
export type SortMode = "threaded" | "recent" | "relevance";

/** Which archive states the picker shows. */
export type ArchiveFilter = "active" | "archived" | "all";

/**
 * How the picker expands the tree:
 * - `collapsed` shows no children,
 * - `children` expands fork/clone subtrees and hides subagent rows,
 * - `all` expands everything, subagents included.
 */
export type ExpansionMode = "collapsed" | "children" | "all";

/**
 * How a child session came to be, from its file content:
 * - `fork`: a clone/fork copied this session's parent entries,
 * - `subagent`: a fresh subagent session (possibly with textual inherited context).
 */
export type SessionRelation = "fork" | "subagent";

/** A loaded session file plus what the archive tree knows about it. */
export interface SessionRecord {
	/** Original header identity and searchable preview, when provided by the catalog. */
	rawId?: string | number | boolean | null;
	titleText?: string;
	resolvedParentPath?: string | null;
	physicalIdentity?: { realPath: string; dev: number; ino: number; size: number; mtimeMs: number };
	/** Present for rows backed by the configured remote archive. */
	remote?: RemoteSessionRef;
	/** False for display-only remote rows whose summary or payload is invalid. */
	actionable?: boolean;
	info: SessionInfo;
	archived: boolean;
	/** Archive time from the index, falling back to `info.modified`. */
	archiveDate: Date;
	/** Set on child sessions only; a root has no relation. */
	relation?: SessionRelation;
}
