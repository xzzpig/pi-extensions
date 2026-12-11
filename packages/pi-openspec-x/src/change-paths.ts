import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export class UnsafeChangePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeChangePathError";
  }
}
export function validateChangeId(value: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 128 ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value)
  ) {
    throw new UnsafeChangePathError(
      "Change id must be a 1–128 character lowercase kebab identifier.",
    );
  }
  return value;
}
type Identity = {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
};
function sameNode(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}
function sameFile(a: Identity, b: Identity): boolean {
  return (
    sameNode(a, b) &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
function statOrAbsent(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
function safeParts(relative: string): string[] {
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.includes("\\") ||
    relative.includes("\0")
  )
    throw new UnsafeChangePathError("Invalid relative change path.");
  const parts = relative.split("/");
  if (
    parts.some(
      (part) =>
        part === "." || part === ".." || !/^[a-zA-Z0-9_.-]+$/.test(part),
    )
  )
    throw new UnsafeChangePathError("Invalid change path component.");
  return parts;
}
function inside(child: string, root: string): boolean {
  const relative = path.relative(root, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}
interface DirectoryIdentity {
  readonly target: string;
  readonly stat: fs.Stats | undefined;
}
function directoryIdentity(target: string, root: string): DirectoryIdentity {
  const stat = statOrAbsent(target);
  if (
    stat &&
    (!stat.isDirectory() ||
      stat.isSymbolicLink() ||
      !inside(fs.realpathSync(target), root))
  ) {
    throw new UnsafeChangePathError(
      `Managed change directory must not be a link or escape its project: ${target}`,
    );
  }
  return { target, stat };
}
function assertDirectories(
  chain: readonly DirectoryIdentity[],
  root: string,
): void {
  for (const old of chain) {
    const current = directoryIdentity(old.target, root).stat;
    if (old.stat ? !current || !sameNode(old.stat, current) : !!current)
      throw new UnsafeChangePathError(
        "Managed change directory identity changed.",
      );
  }
}
/** A read-only lease. It is not a write authorization or a mkdir operation. */
export interface ChangeReadPaths {
  readonly projectRoot: string;
  readonly changeId: string;
  readonly directory: string;
  readonly exists: boolean;
  assertCurrent(): void;
  file(relative: string): string;
  readText(relative: string, maxBytes?: number): string;
}
export function readProjectDirectory(project: string) {
  const requested = path.resolve(project);
  const stat = fs.lstatSync(requested);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new UnsafeChangePathError("Project root must be a real directory.");
  return { root: fs.realpathSync(requested), dev: stat.dev, ino: stat.ino };
}

export function resolveProjectRoot(project: string): string {
  return readProjectDirectory(project).root;
}
export function prepareChangeDirectory(project: string, id: string) {
  const changeId = validateChangeId(id);
  const root = resolveProjectRoot(project);
  const openspec = path.join(root, "openspec");
  const changes = path.join(openspec, "changes");
  const directory = path.join(changes, changeId);
  const chain = [root, openspec, changes].map((target) =>
    directoryIdentity(target, root),
  );
  if (!chain[1].stat)
    throw new UnsafeChangePathError("No existing project-local OpenSpec root.");
  function assertAbsent() {
    assertDirectories(chain, root);
    if (statOrAbsent(directory))
      throw new UnsafeChangePathError(
        `OpenSpec change ${changeId} already exists.`,
      );
  }
  assertAbsent();
  return {
    root,
    directory,
    assertAbsent,
    confirm() {
      // The CLI may have materialized the changes directory in an existing root.
      assertDirectories(
        chain.filter(({ stat }) => stat),
        root,
      );
      if (!directoryIdentity(changes, root).stat)
        throw new UnsafeChangePathError(
          "OpenSpec changes directory was not created.",
        );
      if (!directoryIdentity(directory, root).stat)
        throw new UnsafeChangePathError(
          "OpenSpec did not create the expected change directory.",
        );
      return resolveChangePaths(root, changeId);
    },
  };
}

export function resolveChangePaths(
  project: string,
  id: string,
): ChangeReadPaths {
  const changeId = validateChangeId(id);
  const projectRoot = resolveProjectRoot(project);
  const directory = path.join(projectRoot, "openspec", "changes", changeId);
  const chain = [
    projectRoot,
    path.join(projectRoot, "openspec"),
    path.join(projectRoot, "openspec", "changes"),
    directory,
  ].map((target) => directoryIdentity(target, projectRoot));
  const assertCurrent = () => assertDirectories(chain, projectRoot);
  const file = (relative: string) => {
    assertCurrent();
    const parts = safeParts(relative);
    for (let i = 1; i < parts.length; i++)
      directoryIdentity(
        path.join(directory, ...parts.slice(0, i)),
        projectRoot,
      );
    const target = path.join(directory, ...parts);
    const stat = statOrAbsent(target);
    if (stat && (stat.isSymbolicLink() || !stat.isFile()))
      throw new UnsafeChangePathError(
        "Change target must be a regular non-link file.",
      );
    return target;
  };
  return Object.freeze({
    projectRoot,
    changeId,
    directory,
    exists: chain.at(-1)?.stat !== undefined,
    assertCurrent,
    file,
    readText(relative: string, maxBytes = 4 * 1024 * 1024) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
        throw new UnsafeChangePathError("Invalid read budget.");
      const target = file(relative);
      const nested = safeParts(relative)
        .slice(0, -1)
        .map((_part, i, parts) =>
          directoryIdentity(
            path.join(directory, ...parts.slice(0, i + 1)),
            projectRoot,
          ),
        );
      const before = fs.lstatSync(target);
      const fd = fs.openSync(
        target,
        fs.constants.O_RDONLY |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_NONBLOCK,
      );
      try {
        const opened = fs.fstatSync(fd);
        if (
          !opened.isFile() ||
          !sameFile(before, opened) ||
          opened.size > maxBytes
        )
          throw new UnsafeChangePathError(
            "Change file identity or size budget is invalid.",
          );
        const buffer = Buffer.alloc(opened.size + 1);
        let count = 0;
        while (count < buffer.length) {
          const n = fs.readSync(fd, buffer, count, buffer.length - count, null);
          if (!n) break;
          count += n;
        }
        assertCurrent();
        assertDirectories(nested, projectRoot);
        const after = fs.lstatSync(target);
        if (
          count !== opened.size ||
          !sameFile(opened, fs.fstatSync(fd)) ||
          !sameFile(opened, after)
        )
          throw new UnsafeChangePathError(
            "Change file changed during bounded read.",
          );
        try {
          return new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(buffer.subarray(0, count));
        } catch {
          throw new UnsafeChangePathError("Change text is not valid UTF-8.");
        }
      } finally {
        fs.closeSync(fd);
      }
    },
  });
}

export interface ChangeWritePaths {
  readonly directory: string;
  assertCurrent(): void;
  readText(name: string, maxBytes?: number): string | undefined;
  replaceAtomic(
    name: string,
    text: string,
    maxBytes?: number,
    createOnly?: boolean,
  ): void;
  publishFinalReplacement(name: string, text: string, maxBytes: number): void;
  close(): void;
}
interface PinnedDirectory {
  fd: number;
  name: string;
  stat: fs.Stats;
  anchored: string;
}
function anchoredDirectory(fd: number): string {
  const identity = fs.fstatSync(fd);
  for (const prefix of ["/proc/self/fd", "/dev/fd"]) {
    const candidate = `${prefix}/${fd}`;
    try {
      if (!sameNode(identity, fs.statSync(candidate))) continue;
      fs.readdirSync(candidate);
      return candidate;
    } catch {
      /* Try the other descriptor namespace; never use a path fallback. */
    }
  }
  throw new UnsafeChangePathError(
    "This filesystem lacks verified directory-fd access; change writes are unavailable.",
  );
}
function fileIdentity(target: string): fs.Stats | undefined {
  const stat = statOrAbsent(target);
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1))
    throw new UnsafeChangePathError(
      "Write target must be a private regular non-link file.",
    );
  return stat;
}
function readBoundedFd(fd: number, maxBytes: number): Buffer {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new UnsafeChangePathError("Invalid write/read budget.");
  const before = fs.fstatSync(fd);
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes)
    throw new UnsafeChangePathError(
      "Change file identity or byte budget invalid.",
    );
  const buffer = Buffer.alloc(before.size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const n = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
    if (!n) break;
    offset += n;
  }
  if (offset !== before.size || !sameFile(before, fs.fstatSync(fd)))
    throw new UnsafeChangePathError(
      "Change file changed during descriptor read.",
    );
  return buffer.subarray(0, offset);
}
function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(
      fd,
      bytes,
      offset,
      bytes.length - offset,
      offset,
    );
    if (written <= 0)
      throw new UnsafeChangePathError("Short change-file write.");
    offset += written;
  }
}
/** Descriptor-anchored access to a project-owned directory, never to an arbitrary target path. */
export function openProjectWritePaths(
  project: string,
  directoryParts: readonly string[],
  targets: readonly string[],
  createDirectories = true,
): ChangeWritePaths {
  const projectRoot = resolveProjectRoot(project);
  if (directoryParts.some((part) => safeParts(part).length !== 1))
    throw new UnsafeChangePathError("Invalid managed project directory.");
  const chain = [
    projectRoot,
    ...directoryParts.map((_part, i) =>
      path.join(projectRoot, ...directoryParts.slice(0, i + 1)),
    ),
  ].map((target) => directoryIdentity(target, projectRoot));
  const directoryPath = chain.at(-1)!.target;
  const allowed = new Set(targets);
  if (!allowed.size)
    throw new UnsafeChangePathError(
      "At least one declared target is required.",
    );
  const expected = new Map<string, fs.Stats | undefined>();
  for (const name of allowed) {
    if (safeParts(name).length !== 1)
      throw new UnsafeChangePathError(
        "Write targets must be fixed change-local filenames.",
      );
    expected.set(name, fileIdentity(path.join(directoryPath, name)));
  }
  const pins: PinnedDirectory[] = [];
  let closed = false;
  const assertCurrent = () => {
    if (closed) throw new UnsafeChangePathError("Change writer is closed.");
    for (const pin of pins) {
      const now = fs.lstatSync(pin.name);
      if (
        now.isSymbolicLink() ||
        !now.isDirectory() ||
        !sameNode(now, pin.stat) ||
        !sameNode(now, fs.fstatSync(pin.fd))
      )
        throw new UnsafeChangePathError("Pinned change directory changed.");
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    let failure: unknown;
    for (const pin of pins.slice().reverse()) {
      try {
        fs.closeSync(pin.fd);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
  try {
    assertDirectories(chain, projectRoot);
    const rootStat = chain[0]!.stat!;
    const rootFd = fs.openSync(
      projectRoot,
      fs.constants.O_RDONLY |
        fs.constants.O_DIRECTORY |
        fs.constants.O_NOFOLLOW,
    );
    pins.push({
      fd: rootFd,
      name: projectRoot,
      stat: rootStat,
      anchored: "",
    });
    if (!sameNode(rootStat, fs.fstatSync(rootFd)))
      throw new UnsafeChangePathError(
        "Project changed during write acquisition.",
      );
    pins[0]!.anchored = anchoredDirectory(rootFd);
    for (const [i, part] of directoryParts.entries()) {
      assertCurrent();
      const parent = pins[pins.length - 1]!;
      const anchored = `${parent.anchored}/${part}`;
      const lexical = path.join(parent.name, part);
      let stat = statOrAbsent(anchored);
      const original = chain[i + 1]!.stat;
      if (original && (!stat || !sameNode(original, stat)))
        throw new UnsafeChangePathError(
          "Managed project directory changed while opening.",
        );
      if (!stat && createDirectories) {
        try {
          fs.mkdirSync(anchored, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        stat = fs.lstatSync(anchored);
        fs.fsyncSync(parent.fd);
      }
      // Retain ENOENT for read-only callers without creating directories.
      stat ??= fs.lstatSync(anchored);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new UnsafeChangePathError(
          "Managed write directory is not a real directory.",
        );
      const fd = fs.openSync(
        anchored,
        fs.constants.O_RDONLY |
          fs.constants.O_DIRECTORY |
          fs.constants.O_NOFOLLOW,
      );
      pins.push({ fd, name: lexical, stat, anchored: "" });
      if (!sameNode(stat, fs.fstatSync(fd)))
        throw new UnsafeChangePathError(
          "Write directory replaced while opening.",
        );
      pins[pins.length - 1]!.anchored = anchoredDirectory(fd);
      assertCurrent();
    }
    assertCurrent();
    const directory = pins[pins.length - 1]!;
    const targetPath = (name: string) => {
      assertCurrent();
      if (!allowed.has(name))
        throw new UnsafeChangePathError("Undeclared change write target.");
      const target = `${directory.anchored}/${name}`;
      const before = expected.get(name);
      const now = fileIdentity(target);
      if (before ? !now || !sameFile(before, now) : !!now)
        throw new UnsafeChangePathError("Declared change target changed.");
      return target;
    };
    const assertFile = (target: string, fd: number) => {
      assertCurrent();
      const now = fileIdentity(target);
      if (!now || !sameNode(now, fs.fstatSync(fd)))
        throw new UnsafeChangePathError("Change file identity changed.");
    };
    function replaceRecord(
      name: string,
      text: string,
      maxBytes = 32 * 1024 * 1024,
      mode: "create" | "replace" | "publish" = "replace",
    ) {
      const target = targetPath(name);
      const before = expected.get(name);
      if (mode === "create" && before)
        throw new UnsafeChangePathError("Managed record already exists.");
      if (mode === "publish" && !before)
        throw new UnsafeChangePathError(
          "Final replacement requires an existing record.",
        );
      const bytes = Buffer.from(text, "utf8");
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 0 ||
        bytes.length > maxBytes
      )
        throw new UnsafeChangePathError("Projection byte budget exceeded.");
      const temporary = `${directory.anchored}/.opsx-${randomUUID()}.tmp`;
      const fd = fs.openSync(
        temporary,
        fs.constants.O_RDWR |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_NOFOLLOW,
        0o600,
      );
      const owned = fs.fstatSync(fd);
      let descriptorOpen = true;
      let published = false;
      try {
        writeAll(fd, bytes);
        fs.fsyncSync(fd);
        if (!readBoundedFd(fd, maxBytes).equals(bytes))
          throw new UnsafeChangePathError(
            "Projection temporary bytes not confirmed.",
          );
        if (mode === "publish") {
          // Everything that can reject the commit must run before the rename.
          descriptorOpen = false;
          fs.closeSync(fd);
          fs.fsyncSync(directory.fd);
          const staged = fileIdentity(temporary);
          if (!staged || !sameNode(owned, staged))
            throw new UnsafeChangePathError(
              "Final replacement candidate changed.",
            );
        }
        targetPath(name);
        if (mode === "publish") {
          fs.renameSync(temporary, target);
          published = true;
          return;
        }
        if (mode === "create") {
          // Atomic publication without overwriting another writer's binding.
          fs.linkSync(temporary, target);
          fs.unlinkSync(temporary);
        } else {
          fs.renameSync(temporary, target);
        }
        fs.fsyncSync(directory.fd);
        assertFile(target, fd);
        expected.set(name, fs.fstatSync(fd));
      } finally {
        if (descriptorOpen) fs.closeSync(fd);
        if (!published) {
          const remaining = statOrAbsent(temporary);
          if (
            remaining &&
            !remaining.isSymbolicLink() &&
            sameNode(owned, remaining)
          )
            fs.unlinkSync(temporary);
        }
      }
    }
    for (const name of allowed) targetPath(name);
    return Object.freeze<ChangeWritePaths>({
      directory: directoryPath,
      assertCurrent() {
        for (const name of allowed) targetPath(name);
      },
      close,
      readText(name: string, maxBytes = 32 * 1024 * 1024) {
        const target = targetPath(name);
        const before = expected.get(name);
        if (!before) return undefined;
        const fd = fs.openSync(
          target,
          fs.constants.O_RDONLY |
            fs.constants.O_NOFOLLOW |
            fs.constants.O_NONBLOCK,
        );
        try {
          assertFile(target, fd);
          if (!sameFile(before, fs.fstatSync(fd)))
            throw new UnsafeChangePathError(
              "Change file changed while opening.",
            );
          const bytes = readBoundedFd(fd, maxBytes);
          assertFile(target, fd);
          return new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(bytes);
        } finally {
          fs.closeSync(fd);
        }
      },
      replaceAtomic(name, text, maxBytes, createOnly) {
        replaceRecord(name, text, maxBytes, createOnly ? "create" : "replace");
      },
      publishFinalReplacement(name, text, maxBytes) {
        replaceRecord(name, text, maxBytes, "publish");
      },
    });
  } catch (error) {
    close();
    throw error;
  }
}
