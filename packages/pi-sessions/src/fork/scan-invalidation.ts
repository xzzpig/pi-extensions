import { clearLiteCache, forgetScanCache } from "./lite-session-info.ts";
import type { MutationResult } from "./mutation-log.ts";

/** Scope uncertain SDK writes to known intent paths; otherwise retain the safe global fallback. */
export function invalidateUncertainScan(result: MutationResult): void {
  const paths = [...result.touched, ...result.writeIntents];
  if (paths.length) forgetScanCache(paths);
  else clearLiteCache();
}
