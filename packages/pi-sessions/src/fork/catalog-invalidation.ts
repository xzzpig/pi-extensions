import { dirname, resolve } from "node:path";
import { archiveRoot, sessionsRoot, underRoot } from "../paths.ts";
import { clearLiteCache, forgetScanCache } from "./lite-session-info.ts";
import type { MutationResult } from "./mutation-log.ts";
import type { SessionCatalog } from "./session-catalog.ts";

/** Consume one drained operation; write intent alone is not an invalidation. */
export function invalidateCatalog(
  catalog: SessionCatalog,
  result: MutationResult,
  capturedPhysicalPaths: readonly string[] = [],
): void {
  if (result.mutationUncertain) {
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
        if (parent === resolve(archiveRoot()))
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
  const slugDirectory = (path: string): boolean => {
    const live = underRoot(sessionsRoot(), path);
    const archive = underRoot(archiveRoot(), path);
    return Boolean(
      (live && !live.includes("/")) || (archive && !archive.includes("/")),
    );
  };
  const files = paths.filter((path) => !slugDirectory(path));
  if (files.length === 0 && paths.length > 0) {
    for (const path of paths) {
      const live = underRoot(sessionsRoot(), path);
      const archive = underRoot(archiveRoot(), path);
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
    if (resolve(parent) === resolve(archiveRoot()))
      catalog.forgetMembership("archive");
  }
}
