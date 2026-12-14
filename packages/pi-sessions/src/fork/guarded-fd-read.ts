import { fstatSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { noteGuard } from "./guard-probe.ts";

/** Read bounded blocks only while the same open file remains inside its approved tree. */
export function readGuardedFd(
  fd: number,
  root: string,
  path: string,
  singleLink = false,
): Buffer {
  const initial = fstatSync(fd),
    parts: Buffer[] = [],
    block = Buffer.allocUnsafe(64 * 1024);
  while (true) {
    const st = fstatSync(fd),
      actual = realpathSync(`/proc/self/fd/${fd}`),
      part = relative(root, actual);
    if (
      !st.isFile() ||
      st.dev !== initial.dev ||
      st.ino !== initial.ino ||
      (singleLink && st.nlink !== 1) ||
      isAbsolute(part) ||
      part === ".." ||
      part.startsWith(`..${sep}`)
    )
      throw new Error("Descriptor left its approved tree or changed identity");
    const n = readSync(fd, block, 0, block.length, null);
    if (!n) break;
    parts.push(Buffer.from(block.subarray(0, n)));
    noteGuard({ kind: "guarded-read-after-block", path, fd });
  }
  return Buffer.concat(parts);
}
