import {
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  renameSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  archiveRoot,
  isArchived,
  sessionIdFromFile,
  sessionsRoot,
  underRoot,
} from "../paths.ts";
import { clearPending, readPending } from "../state.ts";
import {
  descendantFiles,
  movableFiles,
  protectedKeys,
  moveCompanions,
  stripLegacyTag,
  type ArchiveOptions,
  type RestoreOptions,
} from "../archive.ts";
import {
  readSidecar,
  rebuildSidecarSync,
  removeSidecar,
  sidecarPath,
} from "./archive-sidecar.ts";
import { assertDistinctSessionRoots } from "./session-catalog.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  safeJoinTarget,
  sameFile,
} from "./file-identity.ts";
import { forgetScanCache, isSessionName } from "./lite-session-info.ts";
import { captureCompanionIdentities } from "./companions.ts";
import { preflightMoveCandidate } from "./move-preflight.ts";
import {
  appendIfContinuationDetailed,
  type ContinuationOps,
} from "./continuation.ts";
import {
  beginMutation,
  type MutationScope,
  type MutationResult,
} from "./mutation-log.ts";
import { noteGuard } from "./guard-probe.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import {
  refreshSharedSidecars,
  revokeSharedSidecars,
  type RevokedSidecar,
} from "./inode-sidecars.ts";
import {
  ArchiveConfigError,
  assertLocalMoveSameDevice,
  crossDeviceError,
  isExdev,
  type LocalMovePair,
} from "./storage/config.ts";

/** Wrap rename so an unexpected EXDEV still carries the rclone hint. */
function renameOrCrossDevice(source: string, target: string): void {
  try {
    renameSync(source, target);
  } catch (error) {
    if (isExdev(error)) throw crossDeviceError(error);
    throw error;
  }
}

/** Timestamp suffix that stays valid on every filesystem (no colons). */
function supersededStamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/**
 * Move `source` onto `target`. A target that already exists is folded into the
 * same session when it is only a continuation tail, otherwise it is renamed
 * aside first: a stale copy is never overwritten, only preserved.
 */
function moveSessionFile(
  source: string,
  target: string,
  now: Date,
  mutation: MutationScope,
  continuationOps?: ContinuationOps,
  selectedPath = source,
): string {
  const sourceIdentity = fileIdentity(source);
  mutation.noteWriteIntent(source);
  mutation.noteWriteIntent(selectedPath);
  mutation.noteWriteIntent(target);
  const targetDir = dirname(target);
  const existed = existsSync(targetDir);
  mkdirSync(targetDir, { recursive: true });
  if (!existed) mutation.recordTouched(targetDir);
  const targetDirectory = fileIdentity(targetDir);
  if (!targetDirectory || !matchesIdentity(targetDir, targetDirectory))
    throw new Error("Archive directory identity changed");
  if (existsSync(target)) {
    if (!regularSession(target, archiveRoot()))
      throw new Error("Archive target is not a regular file");
    const targetIdentity = fileIdentity(target);
    if (!targetIdentity) throw new Error("Archive target identity unavailable");
    const previous = readSidecar(target);
    if (
      !matchesIdentity(target, targetIdentity) ||
      !regularSession(target, archiveRoot())
    ) {
      mutation.refuse("invalid-destination");
      throw new Error("Archive target identity changed");
    }
    let shared: RevokedSidecar[] = [];
    if (!matchesIdentity(selectedPath, sourceIdentity)) {
      mutation.refuse("invalid-destination");
      throw new Error("Session source changed");
    }
    const merged = appendIfContinuationDetailed(
      selectedPath,
      target,
      mutation,
      continuationOps,
      () => {
        shared = revokeSharedSidecars(target, mutation);
      },
      targetIdentity,
    );
    if (shared.length)
      refreshSharedSidecars(shared, merged !== "merged-no-bytes", mutation);
    if (merged !== "not-continuation") {
      if (
        (merged === "merged" || merged === "merged-partial") &&
        !readSidecar(target)
      ) {
        if (
          rebuildSidecarSync(target, { archivedAt: previous?.archivedAt })
            .status === "written"
        )
          mutation.recordTouched(sidecarPath(target));
      }
      if (merged === "merged") {
        if (source !== selectedPath) mutation.recordTouched(source);
        return target;
      }
      throw new Error("Continuation could not be completed");
    }
    if (!matchesIdentity(targetDir, targetDirectory))
      throw new Error("Archive directory identity changed");
    removeSidecar(target, mutation);
    const superseded = `${target}.superseded-${supersededStamp(now)}`;
    renameOrCrossDevice(target, superseded);
    mutation.recordTouched(target);
    mutation.recordTouched(superseded);
  } else {
    removeSidecar(target, mutation);
  }
  noteGuard({ kind: "before-move", path: source, target });
  assertDistinctSessionRoots();
  if (
    !matchesIdentity(source, sourceIdentity) ||
    !matchesIdentity(selectedPath, sourceIdentity) ||
    !matchesIdentity(targetDir, targetDirectory) ||
    !regularSession(selectedPath, sessionsRoot()) ||
    safeJoinTarget(targetDir, basename(target), archiveRoot()).kind !==
      "missing"
  ) {
    mutation.refuse("invalid-destination");
    throw new Error("Session source or destination changed");
  }
  renameOrCrossDevice(source, target);
  mutation.recordTouched(source);
  mutation.recordTouched(target);
  forgetScanCache([source, target]);
  if (rebuildSidecarSync(target, { archivedAt: now }).status === "written")
    mutation.recordTouched(sidecarPath(target));
  return target;
}

/**
 * Move a live session file, its descendant sessions and their companions into
 * the archive, maintaining per-session sidecars without writing the legacy index. Returns the
 * archived paths, root first; a file outside the live sessions root is left
 * alone. The root is mandatory (a failure throws so the caller can keep the
 * request pending); a descendant that fails is skipped.
 *
 * A protected file inside the subtree being moved - the session pi is writing,
 * or the target of the shutdown that is running - never moves, and neither do
 * its descendants: pi would keep appending to the old path and the session
 * would vanish from `/resume`. A protected ancestor does not block the move,
 * so archiving a child of the live session still archives that child.
 */
export function forgetAfterMutation(result: MutationResult): void {
  if (!result.performed && !result.mutationUncertain) return;
  const changedFile = result.touched.some((path) => {
    try {
      return !statSync(path).isDirectory();
    } catch {
      return true;
    }
  });
  forgetScanCache(
    result.partial && changedFile
      ? [...result.touched, ...result.writeIntents]
      : result.touched,
  );
}

export function archiveSessionFileImpl(
  file: string,
  options: CheckedOptions = {},
): string[] {
  const mutation = options.mutation ?? beginMutation();
  try {
    return archiveWithMutation(file, options, mutation);
  } finally {
    if (!options.mutation) forgetAfterMutation(mutation.endMutation());
  }
}

type CheckedOptions = ArchiveOptions & {
  beforeWrite?: (paths: string[]) => void;
};
export function runArchiveWithResultImpl(
  file: string,
  options: Omit<CheckedOptions, "mutation"> = {},
): { moved: string[]; mutationResult: MutationResult; error?: unknown } {
  const mutation = beginMutation();
  let moved: string[] = [],
    error: unknown;
  try {
    moved = archiveWithMutation(file, options, mutation);
  } catch (caught) {
    error = caught;
  }
  const mutationResult = mutation.endMutation();
  forgetAfterMutation(mutationResult);
  return { moved, mutationResult, error };
}

function archiveWithMutation(
  file: string,
  options: CheckedOptions,
  mutation: MutationScope,
): string[] {
  if (!hostCapabilities().jsonl) {
    mutation.refuse("invalid-destination");
    return [];
  }
  try {
    assertDistinctSessionRoots();
  } catch (error) {
    if (error instanceof ArchiveConfigError) throw error;
    mutation.refuse("invalid-destination");
    return [];
  }
  if (
    !isSessionName(basename(file)) ||
    underRoot(sessionsRoot(), file) === undefined ||
    !regularSession(file, sessionsRoot())
  ) {
    mutation.refuse("invalid-destination");
    return [];
  }
  const source = resolve(file);
  const pendingKeys =
    options.pendingKey !== undefined
      ? [options.pendingKey]
      : Object.entries(readPending())
          .filter(
            ([, entry]) =>
              typeof entry.path === "string" &&
              entry.path.trim() !== "" &&
              sameFile(entry.path, source),
          )
          .map(([key]) => key);
  const selectedIdentity = fileIdentity(source);
  const protect = protectedKeys(options.protect);
  if (
    protect.has(source) ||
    (options.protect ?? []).some((path) => sameFile(path, source))
  ) {
    mutation.refuse("protected");
    return [];
  }
  const dir = dirname(source);
  const physicalDir = realpathSync(dir);
  const archivedDir = join(archiveRoot(), basename(physicalDir));
  const now = options.now ?? new Date();
  const moved: string[] = [];
  let sessionFiles: string[];
  try {
    sessionFiles = movableFiles(
      [source, ...descendantFiles(dir, source)],
      dir,
      protect,
    );
  } catch (error) {
    if (isExdev(error)) throw crossDeviceError(error);
    mutation.refuse("invalid-destination");
    return [];
  }
  const identities = new Map(
    sessionFiles.map((path) => [
      path,
      path === source
        ? (options.expectedIdentity ?? selectedIdentity)
        : fileIdentity(path),
    ]),
  );
  const companions = new Map<string, string[]>();
  const movePairs: LocalMovePair[] = [];
  for (const [position, sessionFile] of sessionFiles.entries()) {
    const check = preflightMoveCandidate(
      sessionFile,
      dir,
      archivedDir,
      "archive",
      position === 0,
      options.protect ?? [],
    );
    if (check.kind === "refused") {
      if (check.reason === "cross-device") throw crossDeviceError();
      mutation.refuse(check.reason);
      return [];
    }
    if (check.kind === "ok") {
      companions.set(sessionFile, check.companions);
      const target = safeJoinTarget(
        archivedDir,
        basename(sessionFile),
        archiveRoot(),
      );
      if (target.kind === "unsafe") {
        mutation.refuse("invalid-destination");
        return [];
      }
      movePairs.push({
        source: identities.get(sessionFile)?.realPath ?? sessionFile,
        target: target.path,
      });
      for (const companion of check.companions) {
        const part = relative(dir, companion);
        movePairs.push({
          source: join(physicalDir, part),
          target: join(archivedDir, part),
        });
      }
    }
  }
  assertLocalMoveSameDevice(movePairs);
  const approvedCompanions = captureCompanionIdentities(
    [...companions.values()]
      .flat()
      .map((path) => join(physicalDir, relative(dir, path))),
  );
  options.beforeWrite?.(sessionFiles);
  for (const [position, sessionFile] of sessionFiles.entries()) {
    const item = mutation.startMove(
      identities.get(sessionFile)?.realPath ?? sessionFile,
    );
    if (
      !matchesIdentity(sessionFile, identities.get(sessionFile)) ||
      !regularSession(sessionFile, sessionsRoot())
    ) {
      mutation.refuse("invalid-destination");
      if (position === 0) return [];
      mutation.markPartial();
      continue;
    }
    let archived: string;
    try {
      const target = safeJoinTarget(
        archivedDir,
        basename(sessionFile),
        archiveRoot(),
      );
      if (target.kind === "unsafe") {
        mutation.refuse("invalid-destination");
        if (position === 0) return [];
        mutation.markPartial();
        continue;
      }
      assertDistinctSessionRoots();
      const physicalSource = identities.get(sessionFile)!.realPath;
      archived = moveSessionFile(
        physicalSource,
        target.path,
        now,
        mutation,
        options.continuationOps,
        sessionFile,
      );
      if (physicalSource !== sessionFile) mutation.recordTouched(sessionFile);
      forgetScanCache([sessionFile, archived]);
    } catch (error) {
      item.error = String(error);
      mutation.markPartial();
      if (isExdev(error)) throw crossDeviceError(error);
      if (position === 0) throw error;
      continue;
    }
    item.destination = archived;
    moved.push(archived);
    const physicalCompanions = companions
      .get(sessionFile)
      ?.map((path) => join(physicalDir, relative(dir, path)));
    item.companions = physicalCompanions;
    moveCompanions(
      physicalDir,
      archivedDir,
      sessionFile,
      physicalCompanions,
      mutation,
      approvedCompanions,
      sessionsRoot(),
    );
    mutation.finishMove();
  }
  for (const key of pendingKeys) {
    try {
      clearPending(key);
    } catch (error) {
      const root = mutation.moves.values().next().value;
      if (root) root.pendingFailure = String(error);
      mutation.markPartial();
    }
  }
  return moved;
}

/**
 * Move an archived session file, its descendant sessions and their companions
 * back under the live sessions root and remove their sidecars. Returns the
 * live paths, root first; a file outside the archive is left alone. When the
 * live copy of the root already exists - or the root is protected - nothing is
 * restored and the archived copy stays intact; a descendant whose live copy
 * exists is skipped. A protected file inside the subtree is left in the
 * archive, while a protected ancestor does not block the restore.
 */
export function restoreSessionFileImpl(
  file: string,
  options: RestoreOptions = {},
): string[] {
  const mutation = options.mutation ?? beginMutation();
  try {
    return restoreWithMutation(file, options, mutation);
  } finally {
    if (!options.mutation) forgetAfterMutation(mutation.endMutation());
  }
}

/**
 * Enter-resume precheck: compare devices for the whole restore set before
 * resume revokes shared-inode sidecars. A cross-device restore throws with the
 * rclone hint and leaves both files and metadata untouched.
 */
export function assertRestoreLocalDevices(
  file: string,
  protect: readonly string[] = [],
): void {
  if (!hostCapabilities().jsonl) return;
  const source = resolve(file);
  if (
    !isSessionName(basename(source)) ||
    !isArchived(source) ||
    !regularSession(source, archiveRoot())
  )
    return;
  const archivedDir = dirname(source);
  const physicalDir = realpathSync(archivedDir);
  const liveDir = join(sessionsRoot(), basename(physicalDir));
  const keys = protectedKeys(protect);
  const sessionFiles = movableFiles(
    [source, ...descendantFiles(archivedDir, source)],
    archivedDir,
    keys,
  );
  const movePairs: LocalMovePair[] = [];
  for (const [position, sessionFile] of sessionFiles.entries()) {
    const check = preflightMoveCandidate(
      sessionFile,
      archivedDir,
      liveDir,
      "restore",
      position === 0,
      protect,
    );
    if (check.kind === "refused") {
      if (check.reason === "cross-device") throw crossDeviceError();
      return;
    }
    if (check.kind === "skip") continue;
    const target = safeJoinTarget(
      liveDir,
      basename(sessionFile),
      sessionsRoot(),
    );
    if (target.kind === "unsafe") return;
    movePairs.push({
      source: fileIdentity(sessionFile)?.realPath ?? sessionFile,
      target: target.path,
    });
    for (const companion of check.companions) {
      const part = relative(archivedDir, companion);
      movePairs.push({
        source: join(physicalDir, part),
        target: join(liveDir, part),
      });
    }
  }
  assertLocalMoveSameDevice(movePairs);
}

function restoreWithMutation(
  file: string,
  options: RestoreOptions,
  mutation: MutationScope,
): string[] {
  if (!hostCapabilities().jsonl) {
    mutation.refuse("invalid-destination");
    return [];
  }
  try {
    assertDistinctSessionRoots();
  } catch (error) {
    if (error instanceof ArchiveConfigError) throw error;
    mutation.refuse("invalid-destination");
    return [];
  }
  if (
    !isSessionName(basename(file)) ||
    !isArchived(file) ||
    !regularSession(file, archiveRoot())
  ) {
    mutation.refuse("invalid-destination");
    return [];
  }
  const source = resolve(file);
  const selectedIdentity = fileIdentity(source);
  const protect = protectedKeys(options.protect);
  if (
    protect.has(source) ||
    (options.protect ?? []).some((path) => sameFile(path, source))
  ) {
    mutation.refuse("protected");
    return [];
  }
  const archivedDir = dirname(source);
  const physicalDir = realpathSync(archivedDir);
  const liveDir = join(sessionsRoot(), basename(physicalDir));
  const moved: string[] = [];
  let sessionFiles: string[];
  try {
    sessionFiles = movableFiles(
      [source, ...descendantFiles(archivedDir, source)],
      archivedDir,
      protect,
    );
  } catch {
    mutation.refuse("invalid-destination");
    return [];
  }
  const identities = new Map(
    sessionFiles.map((path) => [
      path,
      path === source
        ? (options.expectedIdentity ?? selectedIdentity)
        : fileIdentity(path),
    ]),
  );
  const companions = new Map<string, string[]>();
  const skipped = new Set<string>();
  const movePairs: LocalMovePair[] = [];
  for (const [position, sessionFile] of sessionFiles.entries()) {
    const check = preflightMoveCandidate(
      sessionFile,
      archivedDir,
      liveDir,
      "restore",
      position === 0,
      options.protect ?? [],
    );
    if (check.kind === "refused") {
      if (check.reason === "cross-device") throw crossDeviceError();
      mutation.refuse(check.reason);
      return [];
    }
    if (check.kind === "skip") {
      skipped.add(sessionFile);
      continue;
    }
    companions.set(sessionFile, check.companions);
    const target = safeJoinTarget(
      liveDir,
      basename(sessionFile),
      sessionsRoot(),
    );
    if (target.kind === "unsafe") {
      mutation.refuse("invalid-destination");
      return [];
    }
    movePairs.push({
      source: identities.get(sessionFile)?.realPath ?? sessionFile,
      target: target.path,
    });
    for (const companion of check.companions) {
      const part = relative(archivedDir, companion);
      movePairs.push({
        source: join(physicalDir, part),
        target: join(liveDir, part),
      });
    }
  }
  assertLocalMoveSameDevice(movePairs);
  const approvedCompanions = captureCompanionIdentities(
    [...companions.values()]
      .flat()
      .map((path) => join(physicalDir, relative(archivedDir, path))),
  );
  for (const [position, sessionFile] of sessionFiles.entries()) {
    if (skipped.has(sessionFile)) continue;
    const item = mutation.startMove(
      identities.get(sessionFile)?.realPath ?? sessionFile,
    );
    if (
      !matchesIdentity(sessionFile, identities.get(sessionFile)) ||
      !regularSession(sessionFile, archiveRoot())
    ) {
      mutation.refuse("invalid-destination");
      if (position === 0) return [];
      mutation.markPartial();
      continue;
    }
    const checked = safeJoinTarget(
      liveDir,
      basename(sessionFile),
      sessionsRoot(),
    );
    if (checked.kind === "unsafe") {
      mutation.refuse("invalid-destination");
      if (position === 0) return [];
      mutation.markPartial();
      continue;
    }
    const target = checked.path;
    mutation.noteWriteIntent(sessionFile);
    mutation.noteWriteIntent(identities.get(sessionFile)!.realPath);
    mutation.noteWriteIntent(target);
    if (existsSync(target)) {
      if (position === 0) {
        mutation.refuse("live-exists");
        return [];
      }
      continue;
    }
    try {
      const existed = existsSync(liveDir);
      mkdirSync(liveDir, { recursive: true });
      if (!existed) mutation.recordTouched(liveDir);
      const targetDirectory = fileIdentity(liveDir);
      const physicalSource = identities.get(sessionFile)!.realPath;
      noteGuard({ kind: "before-move", path: physicalSource, target });
      assertDistinctSessionRoots();
      if (
        !matchesIdentity(sessionFile, identities.get(sessionFile)) ||
        !matchesIdentity(liveDir, targetDirectory) ||
        !regularSession(physicalSource, archiveRoot()) ||
        safeJoinTarget(liveDir, basename(target), sessionsRoot()).kind !==
          "missing"
      ) {
        mutation.refuse("invalid-destination");
        throw new Error("Session source or destination changed");
      }
      renameOrCrossDevice(physicalSource, target);
      mutation.recordTouched(physicalSource);
      mutation.recordTouched(sessionFile);
      mutation.recordTouched(target);
    } catch (error) {
      item.error = String(error);
      mutation.markPartial();
      if (isExdev(error)) throw crossDeviceError(error);
      if (position === 0) throw error;
      continue;
    }
    item.destination = target;
    moved.push(target);
    forgetScanCache([sessionFile, target]);
    const physicalCompanions = companions
      .get(sessionFile)
      ?.map((path) => join(physicalDir, relative(archivedDir, path)));
    item.companions = physicalCompanions;
    moveCompanions(
      physicalDir,
      liveDir,
      sessionFile,
      physicalCompanions,
      mutation,
      approvedCompanions,
      archiveRoot(),
    );
    let restoredIdentity = fileIdentity(target);
    const original = identities.get(sessionFile);
    if (
      !restoredIdentity ||
      !original ||
      restoredIdentity.dev !== original.dev ||
      restoredIdentity.ino !== original.ino
    )
      throw new Error("Restored session identity changed");
    stripLegacyTag(target, restoredIdentity, (identity) => {
      restoredIdentity = identity;
    });
    if (!matchesIdentity(target, restoredIdentity))
      throw new Error("Restored session identity changed");
    if (position === 0 && options.onRootRestored)
      options.onRootRestored(restoredIdentity);
    try {
      removeSidecar(join(physicalDir, basename(sessionFile)), mutation);
    } catch {
      mutation.markPartial();
    }
    mutation.finishMove();
  }
  for (const path of moved) {
    try {
      clearPending(sessionIdFromFile(path));
    } catch (error) {
      const item = [...mutation.moves.values()].find(
        (move) => move.destination === path,
      );
      if (item) item.pendingFailure = String(error);
      mutation.markPartial();
    }
  }
  return moved;
}
