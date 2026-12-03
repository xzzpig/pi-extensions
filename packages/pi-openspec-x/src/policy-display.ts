import type { readAppliedSandboxPolicy } from "./dependencies.ts";

export type AppliedSandboxPolicy = ReturnType<typeof readAppliedSandboxPolicy>;

function formatPaths(paths: readonly string[]): string {
  if (!paths.length) return "(none advertised)";
  const entries: string[] = [];
  let remaining = 8192;
  for (const value of paths) {
    const text = JSON.stringify(
      value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "),
    );
    if (entries.length === 128 || text.length + 2 > remaining) break;
    entries.push(text);
    remaining -= text.length + 2;
  }
  return `${entries.join(", ")}${paths.length > entries.length ? ` (and ${paths.length - entries.length} more)` : ""}`;
}

/** The mode prompt, objective and status all describe the same applied snapshot. */
export function renderAppliedWriteBoundary(
  policy: AppliedSandboxPolicy | undefined,
): string {
  if (!policy)
    return "Current sandbox policy unavailable; no write access is inferred.";
  const selected = (policy.selectedProfile ?? "default")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .slice(0, 240);
  if (!policy.filesystemEnforced || policy.startupError)
    return `Selected profile: ${selected}; filesystem isolation not confirmed. No write access is inferred.`;
  return `Selected profile: ${selected}; filesystem isolation active. Effective writable allowlist: ${formatPaths(policy.writeBoundary.allowWrite)}. Effective write denies: ${formatPaths(policy.writeBoundary.denyWrite)}. Denies take precedence.`;
}
