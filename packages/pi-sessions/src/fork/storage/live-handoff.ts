import { parseRelativeParentKey } from "../relative-parent.ts";
import {
  createReadStream,
  createWriteStream,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { pipeline } from "node:stream/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { sessionsRoot, sessionIdFromFile, underRoot } from "../../paths.ts";
import {
  safeCompanions,
  hasProtectedCompanion,
  parseMetadataParent,
} from "../companions.ts";
import { fileIdentity, type FileIdentity, sameFile } from "../file-identity.ts";
import {
  hasSessionHeader,
  isSessionName,
  readLiteSessionInfoSync,
} from "../lite-session-info.ts";
import type { SessionPayload, SessionContent } from "./payload.ts";

export function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}

export function isSafeRemoteRelativePath(value: string): boolean {
  if (
    value === "" ||
    value.startsWith("/") ||
    value.includes("\\") ||
    /\p{Cc}/u.test(value)
  )
    return false;
  return value
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");
}

export function safeComponent(value: string): boolean {
  return (
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !/\p{Cc}/u.test(value)
  );
}

export function isAllowedCompanionRelativePath(
  relativePath: string,
  filename: string,
): boolean {
  if (!isSafeRemoteRelativePath(relativePath)) return false;
  const stem = basename(filename, ".jsonl");
  const id = sessionIdFromFile(filename);
  const parts = relativePath.split("/");
  if (
    safeComponent(stem) &&
    stem !== "subagent-artifacts" &&
    stem !== ".pi-agent-browser-artifacts" &&
    parts.length >= 2 &&
    parts[0] === stem
  )
    return true;
  if (
    safeComponent(id) &&
    parts.length >= 2 &&
    parts[0] === ".pi-agent-browser-artifacts" &&
    parts[1] === id
  )
    return true;
  if (
    safeComponent(id) &&
    parts.length === 2 &&
    parts[0] === "subagent-artifacts" &&
    /^(?:.*)_(?:input\.md|output\.md|meta\.json|transcript\.jsonl)$/.test(
      parts[1]!,
    )
  )
    return true;
  return false;
}

export function companionRootsFor(
  filename: string,
  relativePaths: readonly string[],
): string[] {
  const stem = basename(filename, ".jsonl");
  const roots = new Set<string>();
  for (const relativePath of relativePaths) {
    const parts = relativePath.split("/");
    if (parts[0] === stem) roots.add(parts[0]!);
    else if (parts[0] === ".pi-agent-browser-artifacts")
      roots.add(parts.slice(0, 2).join("/"));
    else roots.add(relativePath);
  }
  return [...roots].sort();
}

const SUBAGENT_ARTIFACT_NAME =
  /^(.*)_(?:input\.md|output\.md|meta\.json|transcript\.jsonl)$/;

export function subagentRunName(relativePath: string): string | undefined {
  const parts = relativePath.split("/");
  if (parts.length !== 2 || parts[0] !== "subagent-artifacts") return undefined;
  const match = SUBAGENT_ARTIFACT_NAME.exec(parts[1]!);
  return match?.[1];
}

interface LocalAncestorSnapshot {
  path: string;
  dev: number;
  ino: number;
  realPath: string;
  symbolicLink: boolean;
}

interface LocalFileSnapshot {
  path: string;
  relative: string;
  role: "jsonl" | "companion";
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  realPath: string;
  ancestors: LocalAncestorSnapshot[];
}

interface CompanionSnapshot {
  files: LocalFileSnapshot[];
  roots: string[];
  dirs: string[];
}

export interface LocalPayloadSnapshot {
  dir: string;
  jsonl: LocalFileSnapshot;
  companions: CompanionSnapshot;
}

export function snapshotRegularFile(
  path: string,
  relativePath: string,
  role: LocalFileSnapshot["role"],
): LocalFileSnapshot {
  const absolute = resolve(path);
  const stat = lstatSync(absolute);
  if (stat.isSymbolicLink())
    throw new Error(`Session or companion is a symbolic link: ${absolute}`);
  if (!stat.isFile())
    throw new Error(`Session or companion is not a regular file: ${absolute}`);
  const realPath = realpathSync(absolute);
  if (
    !Number.isSafeInteger(stat.dev) ||
    !Number.isSafeInteger(stat.ino) ||
    !Number.isFinite(stat.mtimeMs)
  )
    throw new Error(`Reliable source attributes are unavailable: ${absolute}`);
  const rootPath = resolve(sessionsRoot());
  const rootReal = realpathSync(rootPath);
  const ancestors: LocalAncestorSnapshot[] = [];
  let parent = dirname(absolute);
  while (true) {
    const parentStat = lstatSync(parent);
    if (!parentStat.isDirectory() && !parentStat.isSymbolicLink())
      throw new Error(
        `Session or companion ancestor is not a directory: ${parent}`,
      );
    const parentReal = realpathSync(parent);
    if (!inside(rootReal, parentReal))
      throw new Error(
        `Session or companion ancestor escapes the session root: ${parent}`,
      );
    ancestors.push({
      path: parent,
      dev: parentStat.dev,
      ino: parentStat.ino,
      realPath: parentReal,
      symbolicLink: parentStat.isSymbolicLink(),
    });
    if (parent === rootPath) break;
    const next = dirname(parent);
    if (next === parent)
      throw new Error(
        `Session or companion is outside the session root: ${absolute}`,
      );
    parent = next;
  }
  return {
    path: absolute,
    relative: relativePath,
    role,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    realPath,
    ancestors,
  };
}

export function verifyApprovedLocalFile(snapshot: LocalFileSnapshot): void {
  const root = realpathSync(sessionsRoot());
  const current = snapshotRegularFile(
    snapshot.path,
    snapshot.relative,
    snapshot.role,
  );
  if (!inside(root, current.realPath) || !sameLocalFile(snapshot, current))
    throw new Error(
      `Approved local source changed or escaped: ${snapshot.path}`,
    );
}

export function sameLocalFile(
  left: LocalFileSnapshot,
  right: LocalFileSnapshot,
): boolean {
  return (
    left.path === right.path &&
    left.relative === right.relative &&
    left.realPath === right.realPath &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.ancestors.length === right.ancestors.length &&
    left.ancestors.every((ancestor, index) => {
      const next = right.ancestors[index];
      return (
        next !== undefined &&
        ancestor.path === next.path &&
        ancestor.dev === next.dev &&
        ancestor.ino === next.ino &&
        ancestor.realPath === next.realPath &&
        ancestor.symbolicLink === next.symbolicLink
      );
    })
  );
}

export function collectCompanionFiles(
  dir: string,
  file: string,
  roots: readonly string[],
): CompanionSnapshot {
  const rootReal = realpathSync(sessionsRoot());
  const files: LocalFileSnapshot[] = [];
  const dirs: string[] = [];
  const rootList: string[] = [];
  const filename = basename(file);
  const visit = (path: string): void => {
    const absolute = resolve(path);
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink())
      throw new Error(
        `Companion payload contains a symbolic link, refusing remote transfer: ${absolute}`,
      );
    const real = realpathSync(absolute);
    if (!inside(rootReal, real))
      throw new Error(`Companion escapes the session root: ${absolute}`);
    if (stat.isDirectory()) {
      dirs.push(absolute);
      for (const name of readdirSync(absolute).sort())
        visit(join(absolute, name));
      return;
    }
    if (!stat.isFile())
      throw new Error(`Unsupported companion entry: ${absolute}`);
    const relativePath = relative(resolve(dir), absolute).split(sep).join("/");
    if (
      !isSafeRemoteRelativePath(relativePath) ||
      !isAllowedCompanionRelativePath(relativePath, filename)
    )
      throw new Error(`Unsafe companion payload path: ${relativePath}`);
    files.push(snapshotRegularFile(absolute, relativePath, "companion"));
  };
  for (const root of roots) {
    const absolute = resolve(root);
    rootList.push(absolute);
    visit(absolute);
  }
  files.sort((a, b) => a.relative.localeCompare(b.relative));
  dirs.sort(
    (a, b) => b.split(sep).length - a.split(sep).length || b.localeCompare(a),
  );
  return {
    files,
    roots: [...new Set(rootList)].sort(),
    dirs: [...new Set(dirs)],
  };
}

export function recheckLocalPayload(
  source: string,
  snapshot: LocalPayloadSnapshot,
): string | undefined {
  try {
    const currentJsonl = snapshotRegularFile(
      source,
      snapshot.jsonl.relative,
      "jsonl",
    );
    if (!sameLocalFile(snapshot.jsonl, currentJsonl))
      return `local session file changed: ${source}`;
    const roots = safeCompanions(snapshot.dir, source, sessionsRoot());
    if (!roots)
      return `local companions are unavailable or unsafe: ${snapshot.dir}`;
    const current = collectCompanionFiles(snapshot.dir, source, roots);
    if (
      snapshot.companions.roots.length !== current.roots.length ||
      snapshot.companions.roots.some(
        (root, index) => root !== current.roots[index],
      )
    )
      return `local companion set changed: ${snapshot.dir}`;
    const before = new Map(
      snapshot.companions.files.map((entry) => [entry.relative, entry]),
    );
    for (const entry of current.files) {
      const previous = before.get(entry.relative);
      if (!previous)
        return `new local companion payload appeared: ${entry.path}`;
      if (!sameLocalFile(previous, entry))
        return `local companion changed: ${entry.path}`;
      before.delete(entry.relative);
    }
    if (before.size > 0) {
      const missing = [...before.values()][0]!;
      return `local companion payload disappeared: ${missing.path}`;
    }
    return undefined;
  } catch (error) {
    return `local source recheck failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

type LocalTargetState = "missing" | "exists" | "unsafe";

export function inspectLocalTarget(
  path: string,
  root: string,
): LocalTargetState {
  try {
    const rootAbs = resolve(root);
    const target = resolve(path);
    const part = relative(rootAbs, target);
    if (
      part === "" ||
      part === ".." ||
      part.startsWith(`..${sep}`) ||
      isAbsolute(part)
    )
      return "unsafe";
    const pieces = part.split(sep);
    let current = rootAbs;
    for (let index = 0; index < pieces.length; index++) {
      current = join(current, pieces[index]!);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return "missing";
        return "unsafe";
      }
      if (stat.isSymbolicLink()) return "unsafe";
      if (index < pieces.length - 1 && !stat.isDirectory()) return "unsafe";
      if (index === pieces.length - 1) return "exists";
    }
    return "missing";
  } catch {
    return "unsafe";
  }
}

export function ensureManagedRoot(root: string): void {
  const rootAbs = resolve(root);
  let rootStat: ReturnType<typeof lstatSync> | undefined;
  try {
    rootStat = lstatSync(rootAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (rootStat?.isSymbolicLink()) {
    if (!statSync(rootAbs).isDirectory())
      throw new Error(`Sessions root is not a directory: ${rootAbs}`);
    return;
  }
  if (rootStat !== undefined) {
    if (!rootStat.isDirectory())
      throw new Error(`Sessions root is not a directory: ${rootAbs}`);
    return;
  }
  const parent = dirname(rootAbs);
  if (!statSync(parent).isDirectory())
    throw new Error(`Sessions root parent is not a directory: ${parent}`);
  try {
    mkdirSync(rootAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const created = lstatSync(rootAbs);
  if (created.isSymbolicLink() || !created.isDirectory())
    throw new Error(`Sessions root is unsafe: ${rootAbs}`);
}

export function ensureSafeParentDirectories(
  parent: string,
  root: string,
): void {
  ensureManagedRoot(root);
  const rootAbs = resolve(root);
  const parentAbs = resolve(parent);
  const part = relative(rootAbs, parentAbs);
  if (part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error(`Restore target escapes the sessions root: ${parent}`);
  if (part === "") return;
  let current = rootAbs;
  for (const piece of part.split(sep)) {
    current = join(current, piece);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink())
        throw new Error(`Unsafe symbolic link in restore path: ${current}`);
      if (!stat.isDirectory())
        throw new Error(
          `Restore path component is not a directory: ${current}`,
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        mkdirSync(current);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST")
          throw mkdirError;
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory())
          throw new Error(`Restore path component is unsafe: ${current}`);
      }
    }
  }
}

export function installNoOverwrite(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST")
      throw new Error(`Restore target already exists: ${target}`);
    if (code === "EXDEV")
      throw new Error(
        `Restore staging is not on the destination filesystem (EXDEV): ${source} -> ${target}`,
      );
    throw error;
  }
}

function liveContent(file: LocalFileSnapshot): SessionContent {
  return {
    size: file.size,
    async *open(signal) {
      signal?.throwIfAborted();
      verifyApprovedLocalFile(file);
      yield* createReadStream(file.path, { signal });
      verifyApprovedLocalFile(file);
    },
  };
}

/** All removed files and directories are exclusive to one group member. */
export function reserveCleanupPaths(
  snapshot: LocalPayloadSnapshot,
  claimed: Set<string>,
) {
  const paths = [
    snapshot.jsonl.realPath,
    ...snapshot.companions.files.map((item) => item.realPath),
    ...snapshot.companions.dirs.map((dir) => realpathSync(dir)),
  ];
  for (const path of paths) {
    if (claimed.has(path))
      throw new Error(`Conflicting live cleanup scope: ${path}`);
    claimed.add(path);
  }
}
export interface LiveSource {
  payload: SessionPayload;
  check(): void;
  cleanup(): void;
}

export interface LiveTarget {
  path: string;
  targets: readonly string[];
  check(): void;
  install(signal?: AbortSignal): Promise<FileIdentity>;
  installed: string[];
}

function liveCoordinate(origin: string) {
  const [slug, filename, ...extra] = origin.split("/");
  if (
    !slug ||
    !filename ||
    extra.length ||
    !safeComponent(slug) ||
    !safeComponent(filename) ||
    !isSessionName(filename) ||
    !safeComponent(basename(filename, ".jsonl"))
  )
    throw new Error("Invalid live session origin");
  return { slug, filename };
}

/** The only mapping from logical origins and attachment keys to live destinations. */
export class LiveSessionHandoff {
  hasTwin(metadata: import("./payload.ts").SessionMetadata): boolean {
    if (!metadata.id) return false;
    const origin = parseRelativeParentKey(metadata.origin);
    if (!origin || origin.key !== metadata.origin) return false;
    const root = sessionsRoot(),
      file = join(root, origin.key);
    try {
      if (!underRoot(realpathSync(root), realpathSync(file))) return false;
      const header = hasSessionHeader(file, root);
      return header.kind === "session" && header.id === metadata.id;
    } catch {
      return false;
    }
  }
  source(
    file: string,
    protect: readonly string[] = [],
    claimed?: Set<string>,
  ): LiveSource {
    const path = resolve(file);
    const dir = dirname(path);
    const logical = underRoot(sessionsRoot(), path);
    if (
      !logical ||
      logical.split("/").length !== 2 ||
      !isSessionName(path) ||
      protect.some((p) => sameFile(p, path))
    )
      throw new Error(`Unsafe or protected source: ${path}`);
    const roots = safeCompanions(dir, path, sessionsRoot());
    if (!roots || hasProtectedCompanion(roots, protect))
      throw new Error("Unsafe or protected companions");
    const jsonl = snapshotRegularFile(path, basename(path), "jsonl");
    // A cwd alias can be read, but restore must not traverse a symlink. Use the
    // verified physical slug and reject non-round-trippable coordinates now.
    const origin = underRoot(realpathSync(sessionsRoot()), jsonl.realPath);
    if (!origin) throw new Error("Invalid live session origin");
    liveCoordinate(origin);
    const companions = collectCompanionFiles(dir, path, roots);
    if (claimed) reserveCleanupPaths({ dir, jsonl, companions }, claimed);
    const info = readLiteSessionInfoSync(path, sessionsRoot(), {
      completeFirstEntry: true,
    });
    if (!info || info.uncertifiableTail)
      throw new Error(`Invalid session: ${path}`);
    const check = () => {
      const error = recheckLocalPayload(path, { dir, jsonl, companions });
      if (error) throw new Error(error);
    };
    check();
    return {
      payload: {
        metadata: {
          origin,
          ...(logical === origin ? {} : { sourceAlias: logical }),
          cwd: info.cwd,
          name: info.name,
          created: info.created,
          modified: info.modified,
          archivedAt: new Date(),
          messageCount: info.messageCount,
          firstEntryId: info.firstEntryId,
          firstMessage: info.firstMessage,
          ...(info.idPresent ? { id: info.id } : {}),
          ...(info.parentSessionPath !== undefined
            ? { parentSession: info.parentSessionPath }
            : {}),
        },
        content: liveContent(jsonl),
        attachments: companions.files.map((f) => ({
          key: f.relative,
          ...liveContent(f),
        })),
      },
      check,
      cleanup() {
        check();
        for (const entry of companions.files) unlinkSync(entry.path);
        for (const dir of companions.dirs) rmdirSync(dir);
        unlinkSync(path);
      },
    };
  }

  target(payload: SessionPayload): LiveTarget {
    const { metadata, content, attachments } = payload;
    const { slug, filename } = liveCoordinate(metadata.origin);
    const root = sessionsRoot();
    const dir = join(root, slug);
    const path = join(dir, filename);
    const entries = new Map<string, SessionContent>();
    const ownership = new Set<string>();
    for (const item of attachments) {
      if (
        !isAllowedCompanionRelativePath(item.key, filename) ||
        entries.has(item.key)
      )
        throw new Error(`Invalid companion: ${item.key}`);
      const run = subagentRunName(item.key);
      if (run !== undefined)
        ownership.add(`subagent-artifacts/${run}_meta.json`);
      entries.set(item.key, item);
    }
    for (const key of ownership)
      if (!entries.has(key))
        throw new Error(`Missing ownership metadata: ${key}`);
    const keys = [...entries.keys()];
    const targets = [
      ...new Set([...keys, ...companionRootsFor(filename, keys), filename]),
    ].map((key) => join(dir, key));
    const check = () => {
      for (const target of targets)
        if (inspectLocalTarget(target, root) !== "missing")
          throw new Error(`Unsafe or existing target: ${target}`);
    };
    check();
    entries.set(filename, content); // Publish the body last.
    const installed: string[] = [];
    return {
      path,
      targets,
      check,
      installed,
      async install(signal) {
        signal?.throwIfAborted();
        check();
        ensureSafeParentDirectories(dir, root);
        const staging = mkdtempSync(join(dir, ".restore-"));
        try {
          for (const [key, source] of entries) {
            const temp = join(staging, key);
            mkdirSync(dirname(temp), { recursive: true });
            await pipeline(
              source.open(signal),
              createWriteStream(temp, { flags: "wx", mode: 0o600 }),
              { signal },
            );
            if (
              source.size !== undefined &&
              statSync(temp).size !== source.size
            )
              throw new Error(`Size mismatch: ${key}`);
          }
          for (const key of ownership) {
            const owner = parseMetadataParent(
              readFileSync(join(staging, key), "utf8"),
            );
            if (!owner || owner !== sessionIdFromFile(filename))
              throw new Error(`Invalid companion ownership: ${key}`);
          }
          const info = readLiteSessionInfoSync(
            join(staging, filename),
            staging,
            { completeFirstEntry: true },
          );
          if (
            !info ||
            info.uncertifiableTail ||
            info.messageCount !== metadata.messageCount ||
            (metadata.firstEntryId !== undefined &&
              info.firstEntryId !== metadata.firstEntryId) ||
            info.cwd !== metadata.cwd ||
            !Object.is(info.id, metadata.id) ||
            info.idPresent !== Object.hasOwn(metadata, "id") ||
            info.parentSessionPath !== metadata.parentSession
          )
            throw new Error("Restored session identity mismatch");
          signal?.throwIfAborted();
          check();
          for (const key of entries.keys()) {
            const target = join(dir, key);
            ensureSafeParentDirectories(dirname(target), root);
            installNoOverwrite(join(staging, key), target);
            installed.push(target);
          }
          const installedIdentity = fileIdentity(path);
          if (
            !installedIdentity ||
            installedIdentity.dev !== info.identity.dev ||
            installedIdentity.ino !== info.identity.ino ||
            !inside(realpathSync(root), installedIdentity.realPath)
          )
            throw new Error("Installed identity changed");
          return installedIdentity;
        } finally {
          rmSync(staging, { recursive: true, force: true });
        }
      },
    };
  }
}
