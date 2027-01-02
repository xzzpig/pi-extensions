import { dirname, resolve } from "node:path";
import { sessionsRoot, underRoot } from "../../paths.ts";
import { resolveArchiveLocation } from "./config.ts";
import { clearLiteCache, forgetScanCache } from "../lite-session-info.ts";
import type { MutationResult } from "../mutation-log.ts";
import type { SessionCatalog } from "../session-catalog.ts";

function localArchiveRoot(): string | undefined {
  try {
    const location = resolveArchiveLocation({ validateOverlap: false });
    return location.kind === "local" ? location.root : undefined;
  } catch {
    return undefined;
  }
}

/** Consume one drained operation; write intent alone is not an invalidation. */
export function invalidateFileCatalog(
  catalog: SessionCatalog,
  result: MutationResult,
  capturedPhysicalPaths: readonly string[] = [],
): void {
  if (
    [...result.touched, ...result.writeIntents].some((path) => /^[^/]+:/.test(path))
  )
    catalog.forgetRemote();
  // Installation can introduce an active slug regardless of the archive medium.
  for (const path of result.touched) {
    const slug = underRoot(sessionsRoot(), path)?.split("/")[0];
    if (slug) catalog.forgetMembershipIfMissing("live", slug);
  }
  if (result.mutationUncertain) {
    const archiveRoot = localArchiveRoot();
    const affected = [
      ...result.touched,
      ...result.writeIntents,
      ...capturedPhysicalPaths.slice(0, 1),
    ];
    if (affected.length) {
      forgetScanCache(affected);
      catalog.forget(affected);
      for (const path of result.touched) {
        const parent = resolve(dirname(path));
        if (parent === resolve(sessionsRoot()))
          catalog.forgetMembership("live");
        if (archiveRoot !== undefined && parent === resolve(archiveRoot))
          catalog.forgetMembership("archive");
      }
    } else {
      clearLiteCache();
      catalog.forgetAll();
    }
    return;
  }
  if (!result.performed) return;
  if (result.touched.length === 0) {
    const affected = [...capturedPhysicalPaths, ...result.writeIntents];
    if (affected.length) {
      forgetScanCache(affected);
      catalog.forget(affected);
    } else {
      clearLiteCache();
      catalog.forgetAll();
    }
    return;
  }
  const paths = result.touched;
  const archiveRoot = localArchiveRoot();
  const slugDirectory = (path: string): boolean => {
    const live = underRoot(sessionsRoot(), path);
    const archive =
      archiveRoot === undefined ? undefined : underRoot(archiveRoot, path);
    return Boolean(
      (live && !live.includes("/")) || (archive && !archive.includes("/")),
    );
  };
  const files = paths.filter((path) => !slugDirectory(path));
  if (files.length === 0 && paths.length > 0) {
    for (const path of paths) {
      const live = underRoot(sessionsRoot(), path);
      const archive =
        archiveRoot === undefined ? undefined : underRoot(archiveRoot, path);
      if (live && !live.includes("/")) catalog.forgetMembership("live");
      if (archive && !archive.includes("/"))
        catalog.forgetMembership("archive");
      catalog.forget([resolve(path, "placeholder.jsonl")]);
    }
    return;
  }
  const affected = [
    ...paths,
    ...(result.partial
      ? capturedPhysicalPaths
      : capturedPhysicalPaths.slice(0, 1)),
    ...(result.partial ? result.writeIntents : []),
  ];
  forgetScanCache(affected);
  catalog.forget(affected);
  for (const path of paths) {
    const parent = dirname(path);
    if (resolve(parent) === resolve(sessionsRoot()))
      catalog.forgetMembership("live");
    if (archiveRoot !== undefined && resolve(parent) === resolve(archiveRoot))
      catalog.forgetMembership("archive");
  }
}
