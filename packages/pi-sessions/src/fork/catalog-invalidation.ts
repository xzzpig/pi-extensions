import type { MutationResult } from "./mutation-log.ts";
import type { SessionCatalog } from "./session-catalog.ts";
import { invalidateFileCatalog } from "./storage/file-invalidation.ts";

export function invalidateCatalog(
  catalog: SessionCatalog,
  result: MutationResult,
  capturedPhysicalPaths: readonly string[] = [],
): void {
  if (result.performed || result.mutationUncertain) catalog.invalidateArchive();
  invalidateFileCatalog(catalog, result, capturedPhysicalPaths);
}
