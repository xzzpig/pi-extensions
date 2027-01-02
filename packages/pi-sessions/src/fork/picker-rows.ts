import { usableObservation } from "./storage/file-snapshot.ts";
import { observationKey as snapshotKey } from "./storage/file-snapshot.ts";
import { archiveCacheKey } from "./storage/backend.ts";
import { resolve } from "node:path";
import {
  buildRows,
  descendantCounts,
  filterRecords,
  parentPaths,
  type TreeRow,
} from "../sessions.ts";
import { parseQuery } from "../search.ts";
import type {
  ArchiveFilter,
  ExpansionMode,
  Scope,
  SessionRecord,
  SortMode,
} from "../types.ts";

/** The view inputs that determine the picker's row structure. */
export interface PickerRowsInput {
  records: SessionRecord[];
  query: string;
  fullText: boolean;
  archiveFilter: ArchiveFilter;
  scope: Scope;
  namedOnly: boolean;
  sort: SortMode;
  expansionMode: ExpansionMode;
  expandOverrides: ReadonlyMap<string, boolean>;
  /** Whether the current published projection of the item is verified. */
  isVerified?: (record: SessionRecord) => boolean;
}

interface SelectionAnchor {
  path: string;
  identity: string;
  remoteRef?: NonNullable<SessionRecord["observation"]>;
  query: string;
  fullText: boolean;
  generation: number;
}

interface CachedRows {
  key: string;
  rows: TreeRow[];
}

export function selectionKey(record: SessionRecord): string {
  return record.archiveRef
    ? archiveCacheKey(record.archiveRef)
    : resolve(record.info.path);
}

function anchorIdentity(record: SessionRecord): string {
  if (record.archiveRef) return archiveCacheKey(record.archiveRef);
  if (usableObservation(record.observation))
    return snapshotKey(record.observation);
  const published = record.physicalIdentity;
  return [
    "local",
    resolve(record.info.path),
    published?.realPath ?? "",
    published?.dev ?? "",
    published?.ino ?? "",
    published?.size ?? "",
    published?.mtimeMs ?? "",
  ].join("\0");
}

/**
 * Single-view row cache for the picker. Cursor movement, width and path
 * display reuse the cached structure; replacing records, changing the view
 * inputs, changing overrides or releasing a body projection invalidates it.
 */
export class PickerRows {
  private readonly cached: { current?: CachedRows } = {};
  private recordVersion = 0;
  private overrideVersion = 0;
  private anchor: SelectionAnchor | undefined;
  private selectionGeneration = 0;

  /** Drop the cached row tree after the loaded records are replaced. */
  invalidateRecords(): void {
    this.recordVersion++;
    this.cached.current = undefined;
  }

  /** Drop the cached row tree after per-row expansion overrides change. */
  invalidateOverrides(): void {
    this.overrideVersion++;
    this.cached.current = undefined;
  }
  /** A user navigation/selection/action cancels any pending anchor. */
  noteUserSelection(): void {
    this.selectionGeneration++;
    this.anchor = undefined;
  }

  clearAnchor(): void {
    this.anchor = undefined;
  }

  failAnchor(record: SessionRecord): void {
    const anchor = this.anchor;
    if (!anchor) return;
    if (
      anchor.path === record.info.path &&
      anchor.identity === anchorIdentity(record) &&
      anchor.remoteRef === record.observation
    )
      this.anchor = undefined;
  }

  /**
   * Capture the selected path/identity before a same-range reload removes
   * body projections. A still-valid pending anchor is retained across repeated
   * reloads instead of being replaced by a temporary fallback selection.
   */
  captureAnchor(
    input: PickerRowsInput,
    selectedRecord: SessionRecord | undefined,
  ): void {
    if (!input.fullText) {
      this.anchor = undefined;
      return;
    }
    if (
      this.anchor &&
      this.anchor.generation === this.selectionGeneration &&
      this.anchor.query === input.query &&
      this.anchor.fullText === input.fullText
    )
      return;
    if (!selectedRecord) {
      this.anchor = undefined;
      return;
    }
    this.anchor = {
      path: selectedRecord.info.path,
      identity: anchorIdentity(selectedRecord),
      ...(selectedRecord.observation === undefined
        ? {}
        : { remoteRef: selectedRecord.observation }),
      query: input.query,
      fullText: input.fullText,
      generation: this.selectionGeneration,
    };
  }

  /**
   * Resolve path-based selection relocation and one-time anchor restoration.
   * Anchor restoration happens only after the directory is complete, the same
   * identity passed the current round, and the query/generation are unchanged.
   */
  resolveSelection(
    input: PickerRowsInput,
    rows: TreeRow[],
    selectedKey: string | undefined,
    selectedIndex: number,
    loading: boolean,
  ): { selectedKey: string | undefined; selectedIndex: number } {
    if (this.anchor) {
      const anchor = this.anchor;
      if (
        anchor.generation !== this.selectionGeneration ||
        anchor.query !== input.query ||
        anchor.fullText !== input.fullText
      ) {
        this.anchor = undefined;
      } else if (!loading) {
        const record = input.records.find(
          (candidate) => candidate.info.path === anchor.path,
        );
        if (!record) {
          this.anchor = undefined;
        } else if (
          anchorIdentity(record) !== anchor.identity ||
          (record.observation !== undefined &&
            record.observation !== anchor.remoteRef)
        ) {
          this.anchor = undefined;
        } else if (!(input.isVerified?.(record) ?? true)) {
          // Keep waiting for the verification result.
        } else {
          const index = rows.findIndex(
            (row) =>
              row.record.info.path === anchor.path &&
              anchorIdentity(row.record) === anchor.identity,
          );
          if (index >= 0) {
            this.anchor = undefined;
            return {
              selectedKey: selectionKey(record),
              selectedIndex: index,
            };
          }
          this.anchor = undefined;
        }
      }
    }
    if (rows.length === 0) {
      if (!loading) return { selectedKey: undefined, selectedIndex: 0 };
      return { selectedKey, selectedIndex };
    }
    const found = rows.findIndex(
      (row) => selectionKey(row.record) === selectedKey,
    );
    if (found >= 0)
      return {
        selectedKey: selectionKey(rows[found]!.record),
        selectedIndex: found,
      };
    if (!loading) {
      const index = Math.min(selectedIndex, rows.length - 1);
      return {
        selectedKey: selectionKey(rows[index]!.record),
        selectedIndex: index,
      };
    }
    return { selectedKey, selectedIndex };
  }

  rows(input: PickerRowsInput): TreeRow[] {
    const key = JSON.stringify([
      this.recordVersion,
      input.query,
      input.fullText,
      input.archiveFilter,
      input.scope,
      input.namedOnly,
      input.sort,
      input.expansionMode,
      this.overrideVersion,
    ]);
    const current = this.cached.current;
    if (current && current.key === key) return current.rows;
    // Drop the previous view before building so stale rows and records are
    // not retained while the replacement is constructed.
    this.cached.current = undefined;
    const rows = this.build(input);
    this.cached.current = { key, rows };
    return rows;
  }

  isExpanded(input: PickerRowsInput, path: string): boolean {
    const visible =
      input.expansionMode === "all"
        ? input.records
        : input.records.filter((record) => record.relation !== "subagent");
    return this.effectiveExpanded(input, visible).has(path);
  }

  private build(input: PickerRowsInput): TreeRow[] {
    const query = parseQuery(input.query);
    const visible =
      input.expansionMode === "all"
        ? input.records
        : input.records.filter((record) => record.relation !== "subagent");
    // `sortRecords` inside `buildRows` performs the single query match and
    // sort pass; `filterRecords` only applies the non-query filters here.
    const filtered = filterRecords(visible, {
      archiveFilter: input.archiveFilter,
      namedOnly: input.namedOnly,
    });
    return buildRows(filtered, {
      query,
      sort: input.sort,
      expand: this.effectiveExpanded(input, visible),
      descendantCounts: descendantCounts(input.records),
    });
  }

  private effectiveExpanded(
    input: PickerRowsInput,
    visible: SessionRecord[],
  ): Set<string> {
    const expanded = new Set<string>();
    if (input.expansionMode === "all") {
      for (const path of parentPaths(input.records)) expanded.add(path);
    } else if (input.expansionMode === "children") {
      for (const path of parentPaths(visible)) expanded.add(path);
    }
    for (const [path, value] of input.expandOverrides) {
      if (value) expanded.add(path);
      else expanded.delete(path);
    }
    return expanded;
  }
}
