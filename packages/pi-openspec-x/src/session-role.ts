import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const SESSION_ROLE_ENTRY = "active_agent";
type RoleContext = Pick<ExtensionContext, "sessionManager">;

export function readSessionRole(ctx: RoleContext): string | null {
  const latest = ctx.sessionManager
    .getBranch()
    .findLast(
      (row) => row.type === "custom" && row.customType === SESSION_ROLE_ENTRY,
    );
  if (latest?.type !== "custom") return null;
  const data = latest.data as { name?: unknown } | undefined;
  return typeof data?.name === "string" ? data.name : null;
}

/** Session restore never inherits a spec-x lease or clears an operator's role. */
export function registerSessionRoleCleanup(
  pi: ExtensionAPI,
  ownsRole?: (ctx: RoleContext & Pick<ExtensionContext, "cwd">) => boolean,
): void {
  function clearUnownedRole(_event: unknown, ctx: ExtensionContext) {
    if (ownsRole?.(ctx)) return;
    const role = readSessionRole(ctx);
    if (role === "opsx-planner" || role === "opsx-agent")
      pi.appendEntry(SESSION_ROLE_ENTRY, { name: null });
  }
  pi.on("session_start", clearUnownedRole);
  pi.on("session_tree", clearUnownedRole);
}
