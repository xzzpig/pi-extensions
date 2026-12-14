import { randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { matchesIdentity, type FileIdentity } from "./file-identity.ts";

let sequence = 0;

/** Replace a file using a uniquely named, exclusively created sibling. */
export function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  expected?: FileIdentity,
): FileIdentity {
  const temp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${++sequence}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(temp, "wx", 0o600);
    created = true;
    writeFileSync(fd, data);
    const stat = fstatSync(fd);
    const identity: FileIdentity = {
      path: resolve(path),
      realPath: join(realpathSync(dirname(path)), basename(path)),
      dev: stat.dev,
      ino: stat.ino,
    };
    closeSync(fd);
    fd = undefined;
    if (expected && !matchesIdentity(path, expected))
      throw new Error("Atomic write target changed");
    renameSync(temp, path);
    created = false;
    if (!matchesIdentity(path, identity))
      throw new Error("Atomic write result changed");
    return identity;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Preserve the original write failure. */
      }
    }
    if (created) {
      try {
        unlinkSync(temp);
      } catch {
        /* Preserve the original write failure. */
      }
    }
    throw error;
  }
}
