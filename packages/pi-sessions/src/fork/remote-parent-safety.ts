import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sessionsRoot, underRoot } from "../paths.ts";
import { noteRead } from "./io-probe.ts";
import { verifiedDirectoryEntries } from "./session-catalog.ts";
import { hasSessionHeader, isSessionName } from "./lite-session-info.ts";
import {
  readOnlyManagedSessionPath,
  resolveRelativeParent,
  type ParentCandidateDescriptor,
} from "./relative-parent.ts";
import type { RcloneClient } from "./rclone/client.ts";
import type { RcloneArchiveLocation } from "./storage/config.ts";
import { listRemoteSessions, probeRemoteParents } from "./storage/remote-catalog.ts";

/** Logical and physical directory slugs for a live path managed through an alias. */
export function eligibleRemoteParentSlugs(file: string): string[] {
  const root = sessionsRoot();
  const logicalDir = dirname(file);
  if (underRoot(root, logicalDir) === undefined) return [];
  const slugs = new Set([basename(logicalDir)]);
  try {
    const physicalRoot = realpathSync(root);
    const physicalDir = realpathSync(logicalDir);
    if (underRoot(physicalRoot, physicalDir) !== undefined)
      slugs.add(basename(physicalDir));
  } catch {
    /* A vanished physical alias has no additional eligible key. */
  }
  return [...slugs];
}

export interface AmbiguousRemoteParentOptions {
  /** Restrict slug keys and summary reads to the current tree's members. */
  members?: readonly string[];
}

/** Relative parent keys ambiguous when live and remote identities are considered together. */
export async function ambiguousRemoteParentKeys(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  file: string,
  options: AmbiguousRemoteParentOptions = {},
): Promise<Set<string>> {
  const root = sessionsRoot();
  const ambiguous = new Set<string>();
  const headerCache = new Map<
    string,
    ReturnType<typeof hasSessionHeader>
  >();
  const allowedBySlug = new Map<string, Set<string>>();
  let slugs: string[];
  if (options.members !== undefined) {
    for (const member of options.members) {
      const filename = basename(member);
      for (const slug of eligibleRemoteParentSlugs(member)) {
        let filenames = allowedBySlug.get(slug);
        if (!filenames) {
          filenames = new Set();
          allowedBySlug.set(slug, filenames);
        }
        filenames.add(filename);
      }
    }
    slugs = [...allowedBySlug.keys()];
  } else {
    slugs = eligibleRemoteParentSlugs(file);
  }
  for (const slug of slugs) {
    const allowed = allowedBySlug.get(slug);
    const local = new Map<string, string>();
    const liveDir = join(root, slug);
    for (const entry of verifiedDirectoryEntries(liveDir, root)) {
      if (
        (!entry.isFile() && !entry.isSymbolicLink()) ||
        !isSessionName(entry.name)
      )
        continue;
      if (allowed && !allowed.has(entry.name)) continue;
      const path = join(liveDir, entry.name);
      if (!readOnlyManagedSessionPath(path, root)) continue;
      local.set(entry.name, path);
    }
    const remoteEntries = options.members !== undefined
      ? await probeRemoteParents(client, location, slug, local.keys())
      : await listRemoteSessions(client, location, slug, {
          includeSession: (filename) => local.has(filename),
        });
    for (const entry of remoteEntries) {
      if (!entry.summary || entry.error)
        throw new Error(
          entry.error ?? `Missing remote summary: ${entry.layout.summaryPath}`,
        );
      const path = local.get(entry.layout.filename)!;
      const { dev, ino } = statSync(path, { bigint: true });
      const physical = `${dev}:${ino}`;
      let header = headerCache.get(physical);
      if (!header) {
        header = hasSessionHeader(path, root);
        headerCache.set(physical, header);
      }
      const key = `${slug}/${entry.layout.filename}`;
      const candidates: ParentCandidateDescriptor[] = [
        {
          path,
          key,
          preference: 0,
          id: header.kind === "session" ? header.id : undefined,
          idKnown: true,
          kind: header.kind === "session" ? "session" : "unknown",
          localRoot: root,
          localTree: "live",
        },
        {
          path: entry.layout.jsonlPath,
          key,
          preference: 1,
          remote: true,
          id: entry.summary.idPresent
            ? entry.summary.idNegativeZero
              ? -0
              : entry.summary.id
            : undefined,
          idKnown: true,
          kind: "session",
        },
      ];
      noteRead({ kind: "ambiguityGroup", path: key, count: candidates.length });
      const resolution = resolveRelativeParent(`/foreign/sessions/${key}`, {
        candidates,
        includeLocalRoots: false,
      });
      if (resolution.status === "ambiguous") ambiguous.add(key);
    }
  }
  return ambiguous;
}
