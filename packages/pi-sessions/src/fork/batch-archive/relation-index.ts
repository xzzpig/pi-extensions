import {
  lstatSync,
  readlinkSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { twinPaths } from "../../paths.ts";
import { fileIdentity } from "../file-identity.ts";
import { noteRead } from "../io-probe.ts";
import {
  matchesParentCandidate,
  parentCandidatePaths,
} from "../parent-candidates.ts";
import { localManagedRoots } from "../relative-parent.ts";

export interface RelationMemberSeed {
  path: string;
  stamp: string;
  parent?: string;
  activity?: number;
  reason?: string;
}

export interface RelationTree {
  root: string;
  reason?: string;
  members: string[];
  snapshot: Map<string, string>;
  key: string;
}

export interface RelationIndex {
  partitions: Map<string, DirectoryPartition>;
}

interface StoredMember extends RelationMemberSeed {
  fragment: string;
  candidateKeys: Set<string>;
  inodes: Set<string>;
  dependencies: string[];
  dependencySignature: string;
  /** Increments when anything that can change this member's match result changes. */
  ownRevision: number;
}

interface ChildState {
  parent: string;
  mode: "fast" | "strict";
  candidatePath?: string;
  candidateRevision?: number;
  parents: Set<string>;
  ambiguous: boolean;
}

interface ComponentRecord {
  root: string;
  members: string[];
  snapshot: Map<string, string>;
  key: string;
  ambiguous: boolean;
}

export interface DirectoryPartition {
  dir: string;
  dirIdentity: string;
  rootIdentity: string;
  members: Map<string, StoredMember>;
  resolvedPaths: Map<string, string>;
  sortedPaths: string[];
  exactKeyIndex: Map<string, Set<string>>;
  inodeIndex: Map<string, Set<string>>;
  childStates: Map<string, ChildState>;
  children: Set<string>;
  uncertain: Set<string>;
  neighbors: Map<string, Set<string>>;
  components: Set<ComponentRecord>;
  componentByMember: Map<string, ComponentRecord>;
  componentByRoot: Map<string, ComponentRecord>;
  nextRevision: number;
}

const EMPTY_PARENTS: ReadonlySet<string> = new Set();

export function createRelationIndex(): RelationIndex {
  return { partitions: new Map() };
}

export function releaseRelationIndex(index: RelationIndex | undefined): void {
  if (!index) return;
  for (const partition of index.partitions.values()) {
    partition.members.clear();
    partition.resolvedPaths.clear();
    partition.sortedPaths = [];
    partition.exactKeyIndex.clear();
    partition.inodeIndex.clear();
    partition.childStates.clear();
    partition.children.clear();
    partition.uncertain.clear();
    partition.neighbors.clear();
    partition.components.clear();
    partition.componentByMember.clear();
    partition.componentByRoot.clear();
  }
  index.partitions.clear();
}

const REMOTE_IDENTIFIER = /^[A-Za-z0-9_.-]+:/;

function memberFragment(
  member: Pick<StoredMember, "path" | "parent" | "activity" | "stamp">,
): string {
  return JSON.stringify([
    member.path,
    member.parent,
    member.activity,
    member.stamp,
  ]);
}

function safeTwinPaths(file: string): string[] {
  try {
    return twinPaths(file);
  } catch {
    return [resolve(file)];
  }
}

function addDependencyPath(paths: Set<string>, path: string): void {
  if (!path) return;
  paths.add(path);
  paths.add(dirname(path));
}

function collectDependencyPaths(
  file: string,
  keys: readonly string[],
): string[] {
  const paths = new Set<string>();
  const seed = new Set<string>([resolve(file)]);
  for (const key of keys) seed.add(resolve(key));
  for (const path of seed) {
    addDependencyPath(paths, path);
    for (const twin of safeTwinPaths(path)) addDependencyPath(paths, twin);
    try {
      const real = realpathSync(path);
      addDependencyPath(paths, real);
      for (const twin of safeTwinPaths(real)) addDependencyPath(paths, twin);
    } catch {
      /* Missing paths are still recorded for appearance detection. */
    }
    try {
      const prospective = join(realpathSync(dirname(path)), basename(path));
      addDependencyPath(paths, prospective);
      for (const twin of safeTwinPaths(prospective))
        addDependencyPath(paths, twin);
    } catch {
      /* The parent directory may not exist. */
    }
  }
  for (const path of [...paths]) {
    if (!path.endsWith(".jsonl")) continue;
    addDependencyPath(paths, `${path.slice(0, -6)}.meta.json`);
  }
  return [...paths].sort();
}

function pathState(path: string): string {
  let lstatPart = "missing";
  let link = "";
  try {
    const lstat = lstatSync(path, { bigint: true });
    const kind = lstat.isSymbolicLink()
      ? "link"
      : lstat.isDirectory()
        ? "dir"
        : lstat.isFile()
          ? "file"
          : "other";
    lstatPart = `${kind}:${lstat.dev}:${lstat.ino}`;
    if (lstat.isSymbolicLink()) {
      try {
        link = readlinkSync(path);
      } catch {
        link = "unreadable";
      }
    }
  } catch (error) {
    lstatPart = `none:${(error as NodeJS.ErrnoException).code ?? ""}`;
  }
  let statPart = "missing";
  try {
    const stat: BigIntStats = statSync(path, { bigint: true });
    statPart = stat.isDirectory()
      ? `dir:${stat.dev}:${stat.ino}`
      : `file:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    statPart = `none:${(error as NodeJS.ErrnoException).code ?? ""}`;
  }
  let real = "";
  try {
    real = realpathSync(path);
  } catch {
    real = "";
  }
  return `${lstatPart}|${statPart}|${real}|${link}`;
}

/** Per-refresh deduplication; never retained across verification rounds. */
type ProbeCache = Map<string, string>;

function cachedPathState(path: string, cache: ProbeCache): string {
  const cached = cache.get(path);
  if (cached !== undefined) return cached;
  const state = pathState(path);
  cache.set(path, state);
  return state;
}

function dependencySignature(
  dependencies: readonly string[],
  cache: ProbeCache,
): string {
  return dependencies
    .map((dependency) => `${dependency}\0${cachedPathState(dependency, cache)}`)
    .join("\n");
}

function prospectiveRealPath(path: string): string {
  const suffix: string[] = [];
  let cursor = resolve(path);
  while (true) {
    try {
      return join(realpathSync(cursor), ...suffix.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(path);
      suffix.push(basename(cursor));
      cursor = parent;
    }
  }
}

function rootIdentity(): string {
  return localManagedRoots()
    .map(({ root, tree }) => `${tree}:${root}:${prospectiveRealPath(root)}`)
    .sort()
    .join("|");
}

function directoryIdentity(dir: string, cache: ProbeCache): string {
  return `${resolve(dir)}:${cachedPathState(dir, cache)}`;
}

function createPartition(
  dir: string,
  dirIdentity: string,
  rootIdentityValue: string,
): DirectoryPartition {
  return {
    dir,
    dirIdentity,
    rootIdentity: rootIdentityValue,
    members: new Map(),
    resolvedPaths: new Map(),
    sortedPaths: [],
    exactKeyIndex: new Map(),
    inodeIndex: new Map(),
    childStates: new Map(),
    children: new Set(),
    uncertain: new Set(),
    neighbors: new Map(),
    components: new Set(),
    componentByMember: new Map(),
    componentByRoot: new Map(),
    nextRevision: 0,
  };
}

function removeMemberFromIndexes(
  partition: DirectoryPartition,
  member: StoredMember,
): void {
  for (const key of member.candidateKeys) {
    const members = partition.exactKeyIndex.get(key);
    if (!members) continue;
    members.delete(member.path);
    if (members.size === 0) partition.exactKeyIndex.delete(key);
  }
  for (const inode of member.inodes) {
    const members = partition.inodeIndex.get(inode);
    if (!members) continue;
    members.delete(member.path);
    if (members.size === 0) partition.inodeIndex.delete(inode);
  }
}

function addMemberToIndexes(
  partition: DirectoryPartition,
  member: StoredMember,
): void {
  for (const key of member.candidateKeys) {
    let members = partition.exactKeyIndex.get(key);
    if (!members) {
      members = new Set();
      partition.exactKeyIndex.set(key, members);
    }
    members.add(member.path);
  }
  for (const inode of member.inodes) {
    let members = partition.inodeIndex.get(inode);
    if (!members) {
      members = new Set();
      partition.inodeIndex.set(inode, members);
    }
    members.add(member.path);
  }
}

type IdentityCache = Map<string, ReturnType<typeof fileIdentity>>;

function cachedFileIdentity(path: string, cache: IdentityCache) {
  if (cache.has(path)) return cache.get(path);
  const identity = fileIdentity(path);
  cache.set(path, identity);
  return identity;
}

function refreshMemberCandidates(
  partition: DirectoryPartition,
  member: StoredMember,
  initial: boolean,
  probeCache: ProbeCache,
  identityCache: IdentityCache,
): boolean {
  if (
    !initial &&
    member.dependencySignature !== "" &&
    dependencySignature(member.dependencies, probeCache) ===
      member.dependencySignature
  )
    return false;
  const rawKeys = parentCandidatePaths(member.path);
  const candidateKeys = new Set(rawKeys.map((key) => resolve(key)));
  const inodes = new Set<string>();
  for (const key of candidateKeys) {
    const identity = cachedFileIdentity(key, identityCache);
    if (identity) inodes.add(`${identity.dev}:${identity.ino}`);
  }
  const dependencies = collectDependencyPaths(member.path, [
    ...candidateKeys,
  ]);
  const signature = dependencySignature(dependencies, probeCache);
  removeMemberFromIndexes(partition, member);
  member.candidateKeys = candidateKeys;
  member.inodes = inodes;
  member.dependencies = dependencies;
  member.dependencySignature = signature;
  member.ownRevision = ++partition.nextRevision;
  addMemberToIndexes(partition, member);
  return true;
}

/** Reverse candidate lookup for an ordinary direct in-directory parent path. */
function fastCandidatePaths(
  partition: DirectoryPartition,
  parent: string,
  identityCache: IdentityCache,
): string[] | undefined {
  if (!isAbsolute(parent) || REMOTE_IDENTIFIER.test(parent)) return undefined;
  const normalized = resolve(parent);
  // Only a lexically normalized absolute reference can be proven complete from
  // the canonical path/inode indexes. Raw `..`/`.` or repeated separators can
  // change meaning as an intermediate symlink is retargeted even though
  // resolve() stays the same, so run the strict per-round fallback instead.
  if (parent !== normalized) return undefined;
  const directPath = partition.resolvedPaths.get(normalized);
  if (!directPath) return undefined;
  const direct = partition.members.get(directPath);
  if (!direct) return undefined;
  const candidates = new Set<string>();
  const exact = partition.exactKeyIndex.get(normalized);
  if (exact) for (const path of exact) candidates.add(path);
  const directIdentity = cachedFileIdentity(direct.path, identityCache);
  if (directIdentity) {
    const inode = partition.inodeIndex.get(
      `${directIdentity.dev}:${directIdentity.ino}`,
    );
    if (inode) for (const path of inode) candidates.add(path);
  }
  const current = [...candidates].filter((path) => partition.members.has(path));
  if (!current.includes(directPath)) return undefined;
  return current;
}

function sameSet(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function addNeighbor(
  neighbors: Map<string, Set<string>>,
  from: string,
  to: string,
): void {
  let set = neighbors.get(from);
  if (!set) {
    set = new Set();
    neighbors.set(from, set);
  }
  set.add(to);
}

function removeNeighbor(
  neighbors: Map<string, Set<string>>,
  from: string,
  to: string,
): void {
  const set = neighbors.get(from);
  if (!set) return;
  set.delete(to);
  if (set.size === 0) neighbors.delete(from);
}

function treeFor(
  partition: DirectoryPartition,
  component: ComponentRecord,
): RelationTree {
  let reason: string | undefined;
  if (component.ambiguous) reason = "ambiguous parent";
  else {
    for (const path of component.members) {
      const memberReason = partition.members.get(path)?.reason;
      if (memberReason) {
        reason = memberReason;
        break;
      }
    }
  }
  return {
    root: component.root,
    reason,
    members: component.members,
    snapshot: component.snapshot,
    key: component.key,
  };
}

export function relationTrees(partition: DirectoryPartition): RelationTree[] {
  return [...partition.componentByRoot.values()]
    .map((component) => treeFor(partition, component))
    .sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
}

export function findRelationTree(
  partition: DirectoryPartition,
  root: string,
): RelationTree | undefined {
  const component = partition.componentByRoot.get(root);
  return component ? treeFor(partition, component) : undefined;
}

export function refreshRelationPartition(
  index: RelationIndex,
  dir: string,
  seeds: readonly RelationMemberSeed[],
): DirectoryPartition {
  const probeCache: ProbeCache = new Map();
  const identityCache: IdentityCache = new Map();
  const dirKey = resolve(dir);
  const nextDirIdentity = directoryIdentity(dir, probeCache);
  const nextRootIdentity = rootIdentity();
  let partition = index.partitions.get(dirKey);
  if (
    partition &&
    (partition.dirIdentity !== nextDirIdentity ||
      partition.rootIdentity !== nextRootIdentity)
  ) {
    index.partitions.delete(dirKey);
    partition = undefined;
  }
  if (!partition) {
    partition = createPartition(dirKey, nextDirIdentity, nextRootIdentity);
    index.partitions.set(dirKey, partition);
  }
  const dirty = new Set<string>();
  const seedPaths = new Set(seeds.map((seed) => seed.path));
  let touchedPairs: Map<string, readonly [string, string]> | undefined;
  const touchPair = (left: string, right: string): void => {
    const key = left < right ? `${left}\0${right}` : `${right}\0${left}`;
    if (!touchedPairs) touchedPairs = new Map();
    if (!touchedPairs.has(key)) touchedPairs.set(key, [left, right]);
  };

  for (const [path, member] of [...partition.members]) {
    if (seedPaths.has(path)) continue;
    removeMemberFromIndexes(partition, member);
    partition.members.delete(path);
    const resolved = resolve(path);
    if (partition.resolvedPaths.get(resolved) === path)
      partition.resolvedPaths.delete(resolved);
    const previousChild = partition.childStates.get(path);
    if (previousChild) {
      partition.childStates.delete(path);
      if (previousChild.parents.size > 0) partition.children.delete(path);
      if (previousChild.ambiguous) partition.uncertain.delete(path);
      for (const parent of previousChild.parents) touchPair(path, parent);
    }
    dirty.add(path);
  }

  for (const seed of seeds) {
    let member = partition.members.get(seed.path);
    if (!member) {
      member = {
        ...seed,
        fragment: memberFragment(seed),
        candidateKeys: new Set(),
        inodes: new Set(),
        dependencies: [],
        dependencySignature: "",
        ownRevision: 0,
      };
      partition.members.set(seed.path, member);
      partition.resolvedPaths.set(resolve(seed.path), seed.path);
      refreshMemberCandidates(
        partition,
        member,
        true,
        probeCache,
        identityCache,
      );
      dirty.add(seed.path);
      continue;
    }
    const previousFragment = member.fragment;
    member.stamp = seed.stamp;
    member.parent = seed.parent;
    member.activity = seed.activity;
    member.reason = seed.reason;
    member.fragment = memberFragment(member);
    if (member.fragment !== previousFragment) dirty.add(seed.path);
    refreshMemberCandidates(
      partition,
      member,
      false,
      probeCache,
      identityCache,
    );
  }

  const sortedPaths = [...partition.members.keys()].sort();
  partition.sortedPaths = sortedPaths;
  for (const path of sortedPaths) {
    const member = partition.members.get(path)!;
    const previous = partition.childStates.get(path);
    if (!member.parent) {
      if (!previous) continue;
      partition.childStates.delete(path);
      if (previous.parents.size > 0) partition.children.delete(path);
      if (previous.ambiguous) partition.uncertain.delete(path);
      for (const parent of previous.parents) {
        touchPair(path, parent);
        dirty.add(parent);
      }
      dirty.add(path);
      continue;
    }
    const candidates = fastCandidatePaths(
      partition,
      member.parent,
      identityCache,
    );
    let state: ChildState;
    if (candidates && candidates.length === 1) {
      const candidatePath = candidates[0]!;
      const candidate = partition.members.get(candidatePath)!;
      if (
        previous &&
        previous.mode === "fast" &&
        previous.parent === member.parent &&
        previous.candidatePath === candidatePath &&
        previous.candidateRevision === candidate.ownRevision
      ) {
        state = previous;
      } else {
        noteRead({
          kind: "batchCandidatePairs",
          path: member.path,
          count: 1,
        });
        let ambiguous = false;
        const matched = matchesParentCandidate(
          member.parent,
          candidate.candidateKeys,
          () => {
            ambiguous = true;
          },
        );
        const parents = new Set<string>();
        if (matched || ambiguous) parents.add(candidatePath);
        state = {
          parent: member.parent,
          mode: "fast",
          candidatePath,
          candidateRevision: candidate.ownRevision,
          parents,
          ambiguous,
        };
      }
    } else {
      // Unproven candidate completeness (missing, alias, hardlink, relative or
      // external references) always runs the original full matcher every round.
      noteRead({
        kind: "batchCandidatePairs",
        path: member.path,
        count: sortedPaths.length,
      });
      let ambiguous = false;
      const parents = new Set<string>();
      for (const parentPath of sortedPaths) {
        const parent = partition.members.get(parentPath)!;
        let parentAmbiguous = false;
        const matched = matchesParentCandidate(
          member.parent,
          parent.candidateKeys,
          () => {
            parentAmbiguous = true;
            ambiguous = true;
          },
        );
        if (!matched && !parentAmbiguous) continue;
        parents.add(parentPath);
      }
      state = {
        parent: member.parent,
        mode: "strict",
        parents,
        ambiguous,
      };
      if (
        previous &&
        previous.mode === "strict" &&
        previous.parent === state.parent &&
        previous.ambiguous === state.ambiguous &&
        sameSet(previous.parents, state.parents)
      )
        state = previous;
    }
    const previousParents = previous?.parents ?? EMPTY_PARENTS;
    const previousAmbiguous = previous?.ambiguous ?? false;
    const changed =
      !previous ||
      previous.parent !== state.parent ||
      !sameSet(previousParents, state.parents) ||
      previousAmbiguous !== state.ambiguous;
    if (changed) {
      dirty.add(path);
      for (const parent of previousParents) dirty.add(parent);
      for (const parent of state.parents) dirty.add(parent);
      if (!sameSet(previousParents, state.parents)) {
        for (const parent of previousParents) touchPair(path, parent);
        for (const parent of state.parents) touchPair(path, parent);
      }
      const oldHadParents = previousParents.size > 0;
      const newHasParents = state.parents.size > 0;
      if (oldHadParents !== newHasParents) {
        if (newHasParents) partition.children.add(path);
        else partition.children.delete(path);
      }
      if (previousAmbiguous !== state.ambiguous) {
        if (state.ambiguous) partition.uncertain.add(path);
        else partition.uncertain.delete(path);
      }
    }
    if (state !== previous) partition.childStates.set(path, state);
  }

  if (touchedPairs) {
    for (const [left, right] of touchedPairs.values()) {
      const exists =
        partition.childStates.get(left)?.parents.has(right) === true ||
        partition.childStates.get(right)?.parents.has(left) === true;
      if (exists) {
        addNeighbor(partition.neighbors, left, right);
        addNeighbor(partition.neighbors, right, left);
      } else {
        removeNeighbor(partition.neighbors, left, right);
        removeNeighbor(partition.neighbors, right, left);
      }
    }
  }

  const affectedComponents = new Set<ComponentRecord>();
  const dirtyCurrent = new Set<string>();
  if (dirty.size > 0) {
    const processed = new Set<string>();
    const queued = new Set<string>();
    const queue: string[] = [];
    const enqueue = (path: string): void => {
      if (processed.has(path) || queued.has(path)) return;
      queued.add(path);
      queue.push(path);
    };
    for (const path of dirty) enqueue(path);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const path = queue[cursor]!;
      queued.delete(path);
      processed.add(path);
      const current = partition.members.has(path);
      if (current) dirtyCurrent.add(path);
      const component = partition.componentByMember.get(path);
      if (component && !affectedComponents.has(component)) {
        affectedComponents.add(component);
        for (const member of component.members) {
          if (!partition.members.has(member)) continue;
          if (!dirtyCurrent.has(member)) dirtyCurrent.add(member);
          enqueue(member);
        }
      }
      if (!current) continue;
      const adjacent = partition.neighbors.get(path);
      if (!adjacent) continue;
      for (const next of adjacent) {
        if (!partition.members.has(next)) continue;
        if (!dirtyCurrent.has(next)) dirtyCurrent.add(next);
        enqueue(next);
      }
    }
  }

  for (const component of affectedComponents) {
    for (const member of component.members) {
      if (partition.componentByMember.get(member) === component)
        partition.componentByMember.delete(member);
    }
    if (partition.componentByRoot.get(component.root) === component)
      partition.componentByRoot.delete(component.root);
    partition.components.delete(component);
  }

  if (dirtyCurrent.size > 0) {
    const sortedDirty = sortedPaths.filter((path) => dirtyCurrent.has(path));
    const adjacency = new Map<string, Set<string>>();
    for (const path of sortedDirty) adjacency.set(path, new Set());
    // Rebuild dirty adjacency in the original outer-child/inner-parent sorted
    // order so multi-root traversal keeps the same roots[0], without scanning
    // every parent for every child.
    for (const child of sortedDirty) {
      const parents = partition.childStates.get(child)?.parents;
      if (!parents || parents.size === 0) continue;
      for (const parent of [...parents].sort()) {
        if (!dirtyCurrent.has(parent)) continue;
        adjacency.get(child)!.add(parent);
        adjacency.get(parent)!.add(child);
      }
    }
    const seen = new Set<string>();
    for (const seed of sortedDirty) {
      if (seen.has(seed)) continue;
      const componentSet = new Set([seed]);
      for (const path of componentSet) {
        seen.add(path);
        for (const neighbor of adjacency.get(path) ?? [])
          componentSet.add(neighbor);
      }
      const roots = [...componentSet].filter(
        (path) => !partition.children.has(path),
      );
      const group = [...componentSet].sort();
      const ambiguous =
        roots.length !== 1 ||
        group.some((path) => partition.uncertain.has(path));
      const root = roots[0] ?? seed;
      const groupMembers = group.map((path) => partition.members.get(path)!);
      const snapshot = new Map(
        groupMembers.map((member) => [realpathSync(member.path), member.stamp]),
      );
      const key = JSON.stringify(
        groupMembers.map((member) => [
          member.path,
          member.parent,
          member.activity,
          member.stamp,
        ]),
      );
      const component: ComponentRecord = {
        root,
        members: group,
        snapshot,
        key,
        ambiguous,
      };
      partition.components.add(component);
      for (const path of group) partition.componentByMember.set(path, component);
      partition.componentByRoot.set(root, component);
      noteRead({ kind: "batchComponent", path: root, members: group.length });
    }
  }
  return partition;
}
