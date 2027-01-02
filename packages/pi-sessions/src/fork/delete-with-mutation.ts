import { withLiveDiscovery } from "./storage/config.ts";
import { usableObservation } from "./storage/file-snapshot.ts";
import type { InteractiveCheck } from "./storage/remote-companion-check.ts";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { descendantFiles } from "../archive.ts";
import { archiveRoot, isArchived, sessionsRoot, underRoot } from "../paths.ts";
import {
  defaultDeleteOps,
  type DeleteOptions,
  type DeleteResult,
  type DeleteOps,
} from "../delete.ts";
import type { SessionRecord } from "../types.ts";
import { selectionBackend } from "./remote-operations.ts";
import { mountedArchiveRoot } from "./storage/config.ts";
import { RemoteDeleteError } from "./storage/remote-actions.ts";
import { assertDistinctSessionRoots } from "./session-catalog.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  sameFile,
} from "./file-identity.ts";
import { physicalTwinCandidates } from "./physical-twins.ts";
import {
  forgetScanCache,
  hasSessionHeader,
  isSessionName,
} from "./lite-session-info.ts";
import { hasProtectedCompanion, safeCompanions } from "./companions.ts";
import {
  beginMutation,
  type MutationResult,
  type MutationScope,
} from "./mutation-log.ts";
import {
  captureDeleteIdentity,
  deleteIdentityMatches,
  resolveDeleteOps,
} from "./delete-ops.ts";
import { clearPending, readPending } from "../state.ts";
import { removeSidecar } from "./archive-sidecar.ts";
import { hostCapabilities } from "./host-capabilities.ts";

/** Resolved keys of the protected files, twins included. */
function protectedKeys(protect: readonly string[] | undefined): Set<string> {
  const keys = new Set<string>();
  for (const path of protect ?? []) {
    for (const twin of physicalTwinCandidates(path)) keys.add(resolve(twin));
  }
  return keys;
}

/** Absolute paths, first occurrence wins. */
function unique(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const absolute = resolve(path);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    result.push(absolute);
  }
  return result;
}

type NativeDeleteOptions = DeleteOptions & {
  onDeleteGroup?(source: string, paths: readonly string[]): void;
};
export function deleteWithMutation(
  file: string,
  options: NativeDeleteOptions,
  mutation: MutationScope,
): DeleteResult {
  if (!hostCapabilities().jsonl) {
    mutation.refuse("invalid-destination");
    return { deleted: [], failed: [], refused: true };
  }
  try {
    if (options.deleteScope !== "selected-side") assertDistinctSessionRoots();
  } catch {
    mutation.refuse("invalid-destination");
    return { deleted: [], failed: [], refused: true };
  }
  let remote = false;
  try {
    remote = options.deleteScope
      ? options.deleteScope === "selected-side"
      : mountedArchiveRoot() === undefined;
  } catch {
    mutation.refuse("invalid-destination");
    return { deleted: [], failed: [], refused: true };
  }
  return withLiveDiscovery(remote, (): DeleteResult => {
    const treeFor = (path: string): string =>
      remote
        ? sessionsRoot()
        : isArchived(path)
          ? archiveRoot()
          : sessionsRoot();
    const root = resolve(file);
    const selectedIdentity = options.expectedIdentity ?? fileIdentity(root);
    const tree = treeFor(root);
    if (
      !isSessionName(basename(root)) ||
      underRoot(tree, root) === undefined ||
      !regularSession(root, tree)
    ) {
      mutation.refuse("invalid-destination");
      return { deleted: [], failed: [], refused: true };
    }
    const protect = protectedKeys(options.protect);
    if (
      protect.has(root) ||
      (options.protect ?? []).some((path) => sameFile(path, root))
    ) {
      mutation.refuse("protected");
      return { deleted: [], failed: [], refused: true };
    }

    // Session files first, root first: their twins and descendants follow.
    // Remote mode deletes only the selected local side, never a remote twin.
    const sessions = unique([
      root,
      ...descendantFiles(
        dirname(root),
        root,
        options.ambiguousForeignParentKeys,
      ),
    ]);
    const groups = sessions.map((session) =>
      remote
        ? [session]
        : physicalTwinCandidates(session).filter((twin) => existsSync(twin)),
    );
    const sessionFiles = unique(groups.flat());
    if (
      sessionFiles.some(
        (path) =>
          protect.has(path) ||
          (options.protect ?? []).some((item) => sameFile(item, path)),
      )
    ) {
      mutation.refuse("protected");
      return { deleted: [], failed: [], refused: true };
    }
    const foundCompanions: string[] = [];
    const owned = new Map<string, readonly string[]>();
    for (const sessionFile of sessionFiles) {
      const sourceTree = treeFor(sessionFile);
      const found = safeCompanions(
        dirname(sessionFile),
        sessionFile,
        sourceTree,
      );
      if (!found) {
        mutation.refuse("invalid-destination");
        return { deleted: [], failed: [], refused: true };
      }
      if (hasProtectedCompanion(found, options.protect ?? [])) {
        mutation.refuse("protected");
        return { deleted: [], failed: [], refused: true };
      }
      foundCompanions.push(...found);
      owned.set(sessionFile, found);
    }
    const companions = unique(foundCompanions);
    if (
      [...sessionFiles, ...companions].some(
        (path) =>
          protect.has(path) ||
          (options.protect ?? []).some((item) => sameFile(item, path)),
      )
    ) {
      mutation.refuse("protected");
      return { deleted: [], failed: [], refused: true };
    }
    const identities = new Map(
      sessionFiles.map((path) => [path, fileIdentity(path)]),
    );
    const pendingKeys = new Map<string, string[]>();
    for (const session of sessionFiles) {
      const sessionTree = treeFor(session);
      const header = hasSessionHeader(session, sessionTree);
      for (const [key, pending] of Object.entries(readPending())) {
        if (typeof pending.path !== "string" || pending.path.trim() === "")
          continue;
        const pendingTree = treeFor(pending.path);
        const pendingHeader = hasSessionHeader(pending.path, pendingTree);
        const sameId =
          header.kind === "session" &&
          pendingHeader.kind === "session" &&
          Boolean(header.id) &&
          header.id === pendingHeader.id;
        if (sameFile(session, pending.path) || sameId)
          pendingKeys.set(session, [...(pendingKeys.get(session) ?? []), key]);
      }
    }

    const base = defaultDeleteOps();
    const ops: DeleteOps = resolveDeleteOps(base, options.ops);
    const deleted: string[] = [];
    const failed: string[] = [];

    // Trash handles the whole set in one call, companions included: a delete
    // that can be undone should be undone for the subagent artifacts and
    // screenshots too, not just for the JSONL files. A trash that cannot take
    // directories fails on the call and every path is removed individually.
    if (
      !matchesIdentity(root, selectedIdentity) ||
      sessionFiles.some((path) => !matchesIdentity(path, identities.get(path)))
    ) {
      mutation.refuse("invalid-destination");
      return { deleted: [], failed: [], refused: true };
    }
    const aliases = new Map<string, string>();
    for (const path of sessionFiles)
      aliases.set(identities.get(path)!.realPath, path);
    for (const path of companions)
      aliases.set(join(realpathSync(dirname(path)), basename(path)), path);
    if (options.onDeleteGroup) {
      const physical = new Map(
        [...aliases].map(([path, alias]) => [alias, path]),
      );
      for (const [index, session] of sessions.entries()) {
        const targets = groups[index]!.flatMap((file) => [
          file,
          ...(owned.get(file) ?? []),
        ]);
        options.onDeleteGroup(
          physical.get(session)!,
          targets.map((path) => physical.get(path)!),
        );
      }
    }
    const all = [...aliases.keys()];
    const deleteIdentities = new Map(
      all.map((path) => [
        path,
        captureDeleteIdentity(path, treeFor(aliases.get(path) ?? path)),
      ]),
    );
    for (const [physical, alias] of aliases) {
      mutation.noteWriteIntent(physical);
      mutation.noteWriteIntent(alias);
    }
    const markDeleted = (path: string): void => {
      if (deleted.includes(path)) return;
      deleted.push(path);
      mutation.recordTouched(path);
      const alias = aliases.get(path) ?? path;
      if (alias !== path) mutation.recordTouched(alias);
      const identity = identities.get(alias);
      if (identity)
        mutation.recordSession({
          canonicalPath: identity.realPath,
          dev: identity.dev,
          ino: identity.ino,
        });
    };
    if (all.length > 0) {
      if (ops.trash(all)) {
        for (const path of all) markDeleted(path);
      } else {
        for (const path of all) {
          if (!existsSync(path)) {
            mutation.markPartial();
            markDeleted(path);
            continue;
          }
          try {
            if (!deleteIdentityMatches(path, deleteIdentities.get(path)!)) {
              // The pathname changed or cannot be verified after trash. Do not
              // count a deletion, but invalidate caches for the write intents.
              mutation.refuse("invalid-destination");
              mutation.markUncertain();
              failed.push(path);
              continue;
            }
            ops.remove(path);
            markDeleted(path);
          } catch {
            failed.push(path);
            mutation.markPartial();
          }
        }
      }
    }

    forgetScanCache(deleted);

    // Sidecars are best-effort cleanup after successful JSONL deletion.
    for (const path of deleted) {
      const alias = aliases.get(path) ?? path;
      if (!identities.has(alias)) continue;
      if (!remote && underRoot(archiveRoot(), alias) !== undefined) {
        try {
          removeSidecar(alias, mutation);
        } catch {
          mutation.markPartial();
        }
      }
    }
    for (const path of deleted) {
      for (const key of pendingKeys.get(aliases.get(path) ?? path) ?? []) {
        try {
          clearPending(key);
        } catch {
          mutation.markPartial();
        }
      }
    }

    return { deleted, failed, refused: false };
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Delete one remote session and its same-side descendants through the picker. */
export async function deleteRemoteSession(
  ctx: { ui: { notify(message: string, level?: string): void } },
  record: SessionRecord,
  onMutation?: (result: MutationResult) => void,
  interactive?: InteractiveCheck,
): Promise<
  DeleteResult & {
    sessions: number;
    unconfirmed?: string[];
    notAttempted?: string[];
  }
> {
  const mutation = beginMutation();
  let result: DeleteResult & {
    sessions: number;
    unconfirmed?: string[];
    notAttempted?: string[];
  } = {
    deleted: [],
    failed: [],
    refused: false,
    sessions: 0,
  };
  let failure: unknown;
  let detail: MutationResult;
  try {
    const remote = record.observation;
    if (!remote || record.actionable === false || !usableObservation(remote)) {
      mutation.refuse("invalid-destination");
      result = { ...result, refused: true };
    } else {
      const backend = selectionBackend(record);
      if (!backend.deleteMounted)
        throw new Error("Invalid session destination");
      const outcome = await backend.deleteMounted({
        record,
        interactive,
        mutation,
      });
      result = {
        ...result,
        deleted: outcome.deletedPaths,
        sessions: outcome.sessions,
      };
      for (const path of outcome.deletedPaths) mutation.recordTouched(path);
    }
  } catch (error) {
    failure = error;
    if (error instanceof RemoteDeleteError) {
      mutation.markUncertain();
      mutation.noteWriteIntent(error.failedPath);
      result = {
        ...result,
        deleted: [...error.deletedPaths],
        sessions: error.fullyDeletedSessions,
        unconfirmed: [error.failedPath],
        notAttempted: [...error.notAttemptedPaths],
      };
      for (const path of error.deletedPaths) mutation.recordTouched(path);
    } else mutation.markPartial();
  } finally {
    detail = mutation.endMutation();
    forgetScanCache(
      detail.mutationUncertain
        ? [...detail.touched, ...detail.writeIntents]
        : detail.touched,
    );
    onMutation?.(detail);
  }
  if (failure !== undefined)
    ctx.ui.notify(
      `Failed to delete remote session: ${errorMessage(failure)}`,
      "error",
    );
  else if (result.refused)
    ctx.ui.notify("Invalid session destination", "warning");
  else
    ctx.ui.notify(
      `Deleted ${result.sessions} session${result.sessions === 1 ? "" : "s"}`,
      "info",
    );
  return result;
}

export function deleteSessionFileImpl(
  file: string,
  options: NativeDeleteOptions = {},
): DeleteResult {
  const mutation = options.mutation ?? beginMutation();
  try {
    return deleteWithMutation(file, options, mutation);
  } finally {
    if (!options.mutation) {
      const result = mutation.endMutation();
      if (result.performed)
        forgetScanCache(
          result.partial
            ? [...result.touched, ...result.writeIntents]
            : result.touched,
        );
    }
  }
}
