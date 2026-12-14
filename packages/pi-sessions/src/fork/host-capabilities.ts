import { constants, existsSync } from "node:fs";

export interface HostCapabilities {
  directory: boolean;
  metadata: boolean;
  jsonl: boolean;
}
let override: Partial<HostCapabilities> | undefined;
/** Independent flags enable deterministic capability-degradation tests. */
export function setHostCapabilities(
  next: Partial<HostCapabilities>,
): () => void {
  const previous = override;
  override = next;
  return () => {
    override = previous;
  };
}
export function hostCapabilities(): HostCapabilities {
  const flags =
    typeof constants.O_NONBLOCK === "number" &&
    typeof constants.O_NOFOLLOW === "number";
  const fdPaths = existsSync("/proc/self/fd");
  return {
    directory:
      (override?.directory ?? true) &&
      flags &&
      typeof constants.O_DIRECTORY === "number" &&
      fdPaths,
    metadata: (override?.metadata ?? true) && flags && fdPaths,
    jsonl: (override?.jsonl ?? true) && flags && fdPaths,
  };
}
