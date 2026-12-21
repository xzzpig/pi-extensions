import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
  applyRoleSelection,
  PERMISSION_PROFILE_ENV,
  roleTrustError,
  sessionIdOf,
  type RoleNotice,
} from "./broadcast.ts";
import {
  findRoleAgent,
  isAgentDiscoveryUnavailable,
  listRoleAgents,
  type RoleAgentCandidate,
} from "./discovery.ts";
import { listGlobalPermissionProfiles } from "./permission-profiles.ts";
import { loadSandboxService } from "./sandbox-service.ts";
import {
  ROLE_STATUS_KEYS,
  agentRoleDeclaration,
  clearAgent,
  isEmptyRole,
  projectRoleStatus,
  resolveEffectiveRole,
  selectAgent,
  selectPermissionProfile,
  selectSandboxProfile,
  type AgentRoleDeclaration,
  type RoleSelection,
} from "./state.ts";
import { pickOption, type PickerOption } from "./ui.ts";

/** Entry type pi-permission-system already resolves into an agent identity. */
const ACTIVE_AGENT_ENTRY_TYPE = "active_agent";
/** Picker value and argument keyword for "clear this selection". */
const NONE_VALUE = "__none__";
/** Argument keyword that clears a selection. */
const CLEAR_KEYWORD = "none";

/** True when a command argument asks to clear the selection. */
function isClearArgument(reference: string): boolean {
  return reference.toLowerCase() === CLEAR_KEYWORD;
}

/** Global symbol Starline publishes its optional pill API under. */
const PILL_API_SYMBOL = Symbol.for("pi-starline.pill-api.v1");

/** Minimal subset of Starline's v1 pill API used for click actions. */
interface StarlinePillActionContext {
  ctx: ExtensionContext;
}

type StarlinePillAction = (
  context: StarlinePillActionContext,
) => void | Promise<void>;

interface StarlinePillApi {
  register(key: string, action: StarlinePillAction): () => void;
}

/**
 * Look up Starline's optional pill API without importing it at runtime. Any
 * lookup failure only disables click enhancement.
 */
function getStarlinePillApi(): StarlinePillApi | undefined {
  try {
    const candidate = (globalThis as Record<PropertyKey, unknown>)[
      PILL_API_SYMBOL
    ] as Partial<StarlinePillApi> | null | undefined;
    if (typeof candidate?.register !== "function") return undefined;
    return candidate as StarlinePillApi;
  } catch {
    return undefined;
  }
}

/**
 * Session roles for the interactive session.
 *
 * A role decides which sandbox profile and permission profile the session runs
 * with, mirroring what a subagent gets from its agent definition. It is
 * session-scoped on purpose: nothing is persisted, so a restart starts from no
 * role instead of silently inheriting one.
 */
export default function registerAgentRoleExtension(pi: ExtensionAPI): void {
  let selection: RoleSelection = {};
  let declaration: AgentRoleDeclaration = {};

  const effective = () => resolveEffectiveRole(selection, declaration);

  let displayed: RoleSelection = {};
  let active: ExtensionContext | undefined;
  let revision = 0;
  let generation = 0;
  const operation = (ctx: ExtensionContext) => {
    const started = generation;
    const id = sessionIdOf(ctx);
    return () =>
      started === generation &&
      (!generation || (!!active && sessionIdOf(active) === id));
  };
  let redraw: (() => void) | undefined;
  const bindPicker = (render: () => void) => {
    redraw = render;
    return () => {
      if (redraw === render) redraw = undefined;
    };
  };

  const describeCurrent = (): string => {
    const role = displayed;
    return [
      `agent ${role.agentName ?? "none"}`,
      `sandbox ${role.sandboxProfile ?? "none"}`,
      `perm ${role.permissionProfile ?? "none"}`,
    ].join("  ·  ");
  };

  /**
   * Footer status is cosmetic: the TUI theme is unavailable in headless modes,
   * and a failed status write must never change the role itself.
   */
  const updateStatus = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui") return;
    for (const [key, text] of Object.entries(
      projectRoleStatus(displayed, declaration),
    )) {
      try {
        ctx.ui.setStatus(key, text);
      } catch {
        // Ignore cosmetic status failures for this key.
      }
    }
    try {
      redraw?.();
    } catch {
      /* A detached picker cannot block commands. */
    }
  };

  // Sandbox reads can finish after a permission event. Commit only their own field.
  const refresh = async (ctx: ExtensionContext, sandboxOnly = false) => {
    if (ctx.mode !== "tui") return;
    const token = ++revision;
    const sessionId = sessionIdOf(ctx);
    const role = effective();
    if (!sandboxOnly) {
      displayed = selectPermissionProfile(
        selectSandboxProfile(role, displayed.sandboxProfile),
        process.env[PERMISSION_PROFILE_ENV]?.trim() || role.permissionProfile,
      );
      if (sessionId)
        pi.events.emit("pi-permission-system:profile-request:v1", {
          sessionId,
        });
    }
    let name = role.sandboxProfile;
    try {
      const service = sessionId
        ? await loadSandboxService(sessionId)
        : undefined;
      if (token !== revision) return;
      if (service?.getProfile) name = service.getProfile();
    } catch {
      // Older or unavailable providers leave the local fallback intact.
    }
    if (token !== revision) return;
    displayed = selectSandboxProfile(displayed, name);
    updateStatus(ctx);
  };

  function matchesSession(raw: unknown): raw is { sessionId: string } {
    return (
      active?.mode === "tui" &&
      !!raw &&
      typeof raw === "object" &&
      "sessionId" in raw &&
      typeof raw.sessionId === "string" &&
      raw.sessionId.length > 0 &&
      raw.sessionId === sessionIdOf(active)
    );
  }
  pi.events.on("pi-sandbox:profile-changed:v1", (raw) => {
    if (active && matchesSession(raw)) return refresh(active, true);
  });
  pi.events.on("pi-permission-system:profile-changed:v1", (raw) => {
    if (!active || !matchesSession(raw) || !("profile" in raw)) return;
    if (raw.profile !== undefined && typeof raw.profile !== "string") return;
    displayed = selectPermissionProfile(displayed, raw.profile);
    updateStatus(active);
  });

  const report = (
    ctx: ExtensionContext,
    notices: readonly RoleNotice[],
  ): void => {
    for (const notice of notices)
      ctx.ui.notify(notice.message, notice.severity);
  };

  /** Push the current selection into every enforcing system, then refresh the footer. */
  const applyAndReport = async (
    ctx: ExtensionContext,
    channel: "all" | "sandbox" | "permission" = "all",
  ): Promise<void> => {
    const current = operation(ctx);
    if (!current()) return;
    const outcome = await applyRoleSelection(
      pi,
      ctx,
      selection,
      effective(),
      loadSandboxService,
      channel,
      current,
    );
    if (!current()) return;
    report(ctx, outcome.notices);
    await refresh(ctx);
  };

  const adoptAgent = async (
    ctx: ExtensionContext,
    candidate: RoleAgentCandidate,
  ): Promise<void> => {
    const trustError = roleTrustError(
      candidate,
      ctx.isProjectTrusted?.() === true,
    );
    if (trustError) {
      ctx.ui.notify(trustError, "error");
      return;
    }
    // Adopting an agent is a full re-dress: explicit profile overrides are
    // dropped so the agent's own declaration is the single source.
    selection = selectAgent(candidate.name);
    declaration = agentRoleDeclaration({
      sandbox: candidate.sandboxProfile,
      permissionProfile: candidate.permissionProfile,
    });
    await applyAndReport(ctx);
  };

  const dropAgent = async (ctx: ExtensionContext): Promise<void> => {
    selection = clearAgent(selection);
    declaration = {};
    await applyAndReport(ctx);
  };

  const setSandboxProfile = async (
    ctx: ExtensionContext,
    profileName: string | undefined,
  ): Promise<void> => {
    selection = selectSandboxProfile(selection, profileName);
    await applyAndReport(ctx, "sandbox");
  };

  const setPermissionProfile = async (
    ctx: ExtensionContext,
    profileName: string | undefined,
  ): Promise<void> => {
    selection = selectPermissionProfile(selection, profileName);
    await applyAndReport(ctx, "permission");
  };

  const agentOption = (agent: RoleAgentCandidate): PickerOption<string> => {
    const badges: string[] = [];
    if (agent.sandboxProfile) badges.push(`sandbox: ${agent.sandboxProfile}`);
    if (agent.permissionProfile)
      badges.push(`perm: ${agent.permissionProfile}`);
    const option: PickerOption<string> = {
      value: agent.name,
      label: agent.name,
      current: selection.agentName === agent.name,
    };
    if (agent.description) option.hint = agent.description;
    if (badges.length > 0) option.badges = badges;
    return option;
  };

  const requireUi = (ctx: ExtensionContext): boolean => {
    if (ctx.hasUI) return true;
    ctx.ui.notify("Session roles need an interactive session.", "warning");
    return false;
  };

  const runRoleCommand = async (
    args: string,
    ctx: ExtensionContext,
  ): Promise<void> => {
    const current = operation(ctx);
    if (!current() || !requireUi(ctx)) return;
    const reference = args.trim();
    const listed = await listRoleAgents(pi, ctx.cwd);
    if (!current()) return;
    if (isAgentDiscoveryUnavailable(listed)) {
      ctx.ui.notify(listed.error, "error");
      return;
    }

    if (reference.length > 0) {
      if (isClearArgument(reference)) {
        await dropAgent(ctx);
        return;
      }
      const candidate = findRoleAgent(listed.agents, reference);
      if (!candidate) {
        ctx.ui.notify(
          `Unknown agent '${reference}'. Use /role to pick from the list.`,
          "error",
        );
        return;
      }
      await adoptAgent(ctx, candidate);
      return;
    }

    await refresh(ctx);
    if (!current()) return;
    const options: PickerOption<string>[] = listed.agents.map(agentOption);
    options.push({
      value: NONE_VALUE,
      label: "none — clear the session role",
      current: selection.agentName === undefined,
      danger: true,
    });
    const chosen = await pickOption(
      ctx,
      "Session role",
      options,
      describeCurrent,
      bindPicker,
    );
    if (!current() || chosen === undefined) return;
    if (chosen === NONE_VALUE) {
      await dropAgent(ctx);
      return;
    }
    const candidate = listed.agents.find((agent) => agent.name === chosen);
    if (candidate) await adoptAgent(ctx, candidate);
  };

  const runSandboxProfileCommand = async (
    args: string,
    ctx: ExtensionContext,
  ): Promise<void> => {
    const current = operation(ctx);
    if (!current() || !requireUi(ctx)) return;
    const service = await loadSandboxService(sessionIdOf(ctx));
    if (!current()) return;
    if (!service) {
      ctx.ui.notify(
        "pi-sandbox is not available in this session, so sandbox profiles cannot be selected.",
        "error",
      );
      return;
    }
    let available: string[];
    try {
      available = service.listProfiles?.() ?? [];
    } catch {
      ctx.ui.notify("Sandbox profile registry is unavailable.", "error");
      return;
    }
    const canValidateName = typeof service.listProfiles === "function";
    const reference = args.trim();
    if (reference.length > 0) {
      if (isClearArgument(reference)) {
        await setSandboxProfile(ctx, undefined);
        return;
      }
      if (canValidateName && !available.includes(reference)) {
        // Reject before touching the selection: an unknown name must not leave
        // the session claiming a profile it never applied.
        ctx.ui.notify(`Unknown sandbox profile '${reference}'.`, "error");
        return;
      }
      await setSandboxProfile(ctx, reference);
      return;
    }

    await refresh(ctx);
    if (!current()) return;
    const options: PickerOption<string>[] = available.map((profile) => ({
      value: profile,
      label: profile,
      get current() {
        return displayed.sandboxProfile === profile;
      },
    }));
    options.push({
      value: NONE_VALUE,
      label: "none — clear the sandbox profile",
      get current() {
        return displayed.sandboxProfile === undefined;
      },
      danger: true,
    });
    const chosen = await pickOption(
      ctx,
      "Sandbox profile",
      options,
      describeCurrent,
      bindPicker,
    );
    if (!current() || chosen === undefined) return;
    await setSandboxProfile(ctx, chosen === NONE_VALUE ? undefined : chosen);
  };

  const runPermissionProfileCommand = async (
    args: string,
    ctx: ExtensionContext,
  ): Promise<void> => {
    const current = operation(ctx);
    if (!current() || !requireUi(ctx)) return;
    const registry = listGlobalPermissionProfiles();
    if (registry.error) {
      ctx.ui.notify(registry.error, "error");
      return;
    }
    const reference = args.trim();
    if (reference.length > 0) {
      if (isClearArgument(reference)) {
        await setPermissionProfile(ctx, undefined);
        return;
      }
      if (!registry.profiles.includes(reference)) {
        // Reject before touching the selection: an unknown name must not leave
        // the session claiming a profile it never applied.
        ctx.ui.notify(`Unknown permission profile '${reference}'.`, "error");
        return;
      }
      await setPermissionProfile(ctx, reference);
      return;
    }

    await refresh(ctx);
    if (!current()) return;
    const options: PickerOption<string>[] = registry.profiles.map(
      (profile) => ({
        value: profile,
        label: profile,
        get current() {
          return displayed.permissionProfile === profile;
        },
      }),
    );
    options.push({
      value: NONE_VALUE,
      label: "none — clear the permission profile",
      get current() {
        return displayed.permissionProfile === undefined;
      },
      danger: true,
    });
    const chosen = await pickOption(
      ctx,
      "Permission profile",
      options,
      describeCurrent,
      bindPicker,
    );
    if (!current() || chosen === undefined) return;
    await setPermissionProfile(ctx, chosen === NONE_VALUE ? undefined : chosen);
  };

  pi.registerCommand("role", {
    description:
      "Adopt an agent as this session's role (no argument shows a picker)",
    handler: runRoleCommand,
  });

  pi.registerCommand("sandbox-profile", {
    description:
      "Select this session's sandbox profile (no argument shows a picker)",
    handler: runSandboxProfileCommand,
  });

  pi.registerCommand("permission-profile", {
    description:
      "Select this session's permission profile (no argument shows a picker)",
    handler: runPermissionProfileCommand,
  });

  let unregisterPillActions: Array<() => void> = [];

  const disposePillActions = (): void => {
    const handles = unregisterPillActions;
    unregisterPillActions = [];
    for (const dispose of handles) {
      try {
        dispose();
      } catch {
        // A failed unregister only affects click enhancement.
      }
    }
  };

  const registerPillActions = (): void => {
    const api = getStarlinePillApi();
    if (!api) return;
    const actions: Array<[string, StarlinePillAction]> = [
      [ROLE_STATUS_KEYS.role, (context) => runRoleCommand("", context.ctx)],
      [
        ROLE_STATUS_KEYS.sandbox,
        (context) => runSandboxProfileCommand("", context.ctx),
      ],
      [
        ROLE_STATUS_KEYS.permission,
        (context) => runPermissionProfileCommand("", context.ctx),
      ],
    ];
    for (const [key, action] of actions) {
      try {
        const dispose = api.register(key, action);
        if (typeof dispose === "function") unregisterPillActions.push(dispose);
      } catch {
        // A failed registration only loses click enhancement for that key.
      }
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    generation++;
    revision++;
    redraw = undefined;
    disposePillActions();
    // Every session starts from none, and any identity an earlier session
    // persisted in the same session file is dropped for the same reason: the
    // selection that produced it no longer exists.
    if (!isEmptyRole(selection)) {
      selection = {};
      declaration = {};
    }
    clearStaleActiveAgentIdentity(pi, ctx);
    active = ctx;
    const started = generation;
    displayed = {};
    await refresh(ctx);
    if (started === generation && ctx.mode === "tui") registerPillActions();
  });

  pi.on("session_shutdown", () => {
    redraw = undefined;
    active = undefined;
    generation++;
    revision++;
    disposePillActions();
  });
}

/**
 * Remove an `active_agent` identity left behind by a previous session in the
 * same session file. Without this the permission system would keep applying an
 * agent scope that no longer has a role behind it.
 */
function clearStaleActiveAgentIdentity(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): void {
  if (!hasPersistedActiveAgent(ctx)) return;
  try {
    pi.appendEntry(ACTIVE_AGENT_ENTRY_TYPE, { name: null });
  } catch {
    // Best effort: the identity is advisory and a session that cannot be
    // written must not fail startup.
  }
}

function hasPersistedActiveAgent(ctx: ExtensionContext): boolean {
  try {
    const entries = ctx.sessionManager.getEntries();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index] as {
        type?: string;
        customType?: string;
        data?: { name?: unknown };
      };
      if (
        entry?.type !== "custom" ||
        entry.customType !== ACTIVE_AGENT_ENTRY_TYPE
      )
        continue;
      const name = entry.data?.name;
      return typeof name === "string" && name.length > 0;
    }
  } catch {
    return false;
  }
  return false;
}
