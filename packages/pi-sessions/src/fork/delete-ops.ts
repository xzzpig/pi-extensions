import type { DeleteOps } from "../delete.ts";
let override: Partial<DeleteOps> | undefined;
/** Optional scoped injection for deterministic partial-trash verification. */
export function setDeleteOpsOverride(next: Partial<DeleteOps>): () => void {
  const previous = override;
  override = next;
  return () => {
    override = previous;
  };
}
export function resolveDeleteOps(
  base: DeleteOps,
  explicit?: Partial<DeleteOps>,
): DeleteOps {
  return {
    trash: explicit?.trash ?? override?.trash ?? base.trash,
    remove: explicit?.remove ?? override?.remove ?? base.remove,
  };
}

import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
export interface DeleteIdentity {
  dev: number;
  ino: number;
  parent: string;
  root: string;
  mode: number;
}
/** Capture an entry without following a last-component symlink before trash runs. */
export function captureDeleteIdentity(
  path: string,
  root: string,
): DeleteIdentity {
  const st = lstatSync(path);
  return {
    dev: st.dev,
    ino: st.ino,
    mode: st.mode,
    parent: realpathSync(dirname(path)),
    root: realpathSync(root),
  };
}
export function deleteIdentityMatches(
  path: string,
  expected: DeleteIdentity,
): boolean {
  try {
    const st = lstatSync(path),
      parent = realpathSync(dirname(path));
    const within = relative(expected.root, parent);
    return (
      st.dev === expected.dev &&
      st.ino === expected.ino &&
      st.mode === expected.mode &&
      parent === expected.parent &&
      !isAbsolute(within) &&
      within !== ".." &&
      !within.startsWith(`..${sep}`)
    );
  } catch {
    return false;
  }
}
