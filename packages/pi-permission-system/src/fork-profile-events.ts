import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getActiveAgentName } from "./session/active-agent";
import type { PermissionManager } from "./policy/permission-manager";

// Announce the selection, never the rules. A request covers either startup order
// and lets a host that changes the launcher environment refresh immediately.
export function registerProfileEvents(
  pi: Pick<ExtensionAPI, "events">,
  manager: PermissionManager,
  session?: { readonly lastKnownActiveAgentName: string | null },
) {
  let current: ExtensionContext | undefined;
  let last: string | undefined;
  function publish(force: boolean) {
    if (!current) return;
    try {
      const sessionId = current.sessionManager.getSessionId();
      if (typeof sessionId !== "string" || !sessionId.trim()) return;
      const profile = manager.getSelectedProfile(
        getActiveAgentName(current) ??
          session?.lastKnownActiveAgentName ??
          undefined,
      );
      if (!force && profile === last) return;
      last = profile;
      pi.events.emit("pi-permission-system:profile-changed:v1", {
        sessionId,
        profile,
      });
    } catch {
      // A display query must not affect policy enforcement or session startup.
    }
  }
  let unsubscribe: (() => void) | undefined;
  return {
    start(ctx: ExtensionContext) {
      unsubscribe?.();
      current = ctx.mode === "tui" ? ctx : undefined;
      if (!current) return;
      unsubscribe = pi.events.on(
        "pi-permission-system:profile-request:v1",
        (raw) => {
          if (
            raw &&
            typeof raw === "object" &&
            "sessionId" in raw &&
            typeof raw.sessionId === "string" &&
            raw.sessionId.trim() &&
            raw.sessionId === ctx.sessionManager.getSessionId()
          )
            publish(true);
        },
      );
      publish(true);
    },
    refresh() {
      publish(false);
    },
    stop() {
      current = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
}
