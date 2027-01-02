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
import {
  usableArchiveEntry,
  archiveHandle,
  type ArchiveReader,
} from "./storage/backend.ts";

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

export async function ambiguousArchiveParentKeys(
  backend: ArchiveReader,
  file: string,
  options: AmbiguousRemoteParentOptions = {},
): Promise<Set<string>> {
  const root = sessionsRoot();
  const ambiguous = new Set<string>();
  const headerCache = new Map<string, ReturnType<typeof hasSessionHeader>>();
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
    const remoteEntries = await backend.findParentCandidates(
      [...local.keys()].map((name) => `${slug}/${name}`),
      { exact: options.members !== undefined },
    );
    for (const entry of remoteEntries) {
      if (!usableArchiveEntry(entry))
        throw new Error(entry.error ?? "Missing remote summary");
      const key = `${slug}/${basename(entry.metadata.origin)}`;
      if (key !== entry.metadata.origin && key !== entry.metadata.sourceAlias)
        throw new Error("Invalid parent candidate");
      const path = local.get(basename(key));
      if (!path) throw new Error("Invalid parent candidate");
      const { dev, ino } = statSync(path, { bigint: true });
      const physical = `${dev}:${ino}`;
      let header = headerCache.get(physical);
      if (!header) {
        header = hasSessionHeader(path, root);
        headerCache.set(physical, header);
      }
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
          path: archiveHandle(entry.ref),
          key,
          preference: 1,
          remote: true,
          id: entry.metadata.id,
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
