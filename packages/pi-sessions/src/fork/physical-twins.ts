import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { archiveRoot, isArchived, sessionsRoot, twinPaths } from "../paths.ts";
import { resolveArchiveLocation } from "./storage/config.ts";
import { hasSessionHeader } from "./lite-session-info.ts";
import { twinInTree } from "./file-identity.ts";

/** Only truthy, strictly equal raw header identities establish a destructive twin. */
export function physicalTwinCandidates(file: string): string[] {
  let physical: string;
  try {
    physical = realpathSync(file);
  } catch {
    return [file];
  }
  let remote = false;
  try {
    remote =
      resolveArchiveLocation({ validateOverlap: false }).kind === "rclone";
  } catch {
    /* invalid configuration is rejected by the caller's root checks */
  }
  if (remote) return [file];
  const sourceRoot = isArchived(file) ? archiveRoot() : sessionsRoot();
  const source = hasSessionHeader(file, sourceRoot);
  const result = [file];
  let logical: string;
  try {
    const part = relative(realpathSync(sourceRoot), physical);
    if (isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`))
      return result;
    logical = join(sourceRoot, part);
  } catch {
    return result;
  }
  const other = twinPaths(logical)[1];
  if (!other || source.kind !== "session" || !source.id) return result;
  const otherRoot = isArchived(other) ? archiveRoot() : sessionsRoot();
  if (twinInTree(other, otherRoot).kind !== "inside") return result;
  const header = hasSessionHeader(other, otherRoot);
  if (header.kind === "session" && header.id && header.id === source.id)
    result.push(other);
  return result;
}
