/**
 * Session role state.
 *
 * A role is deliberately session-scoped: nothing here is written to settings,
 * config files, or the session transcript beyond the identity entry the
 * permission system already understands. Closing Pi and starting a new session
 * therefore returns to "no role" with no cleanup step.
 */
export interface RoleSelection {
  /** Agent whose declared role configuration applies to this session. */
  agentName?: string;
  /** Explicit sandbox profile selection; overrides the agent declaration. */
  sandboxProfile?: string;
  /** Explicit permission profile selection; overrides the agent declaration. */
  permissionProfile?: string;
}

/** What an agent definition declares for whichever session adopts it. */
export interface AgentRoleDeclaration {
  sandboxProfile?: string;
  permissionProfile?: string;
}

/** The configuration a session actually runs with, after precedence. */
export interface EffectiveRole {
  agentName?: string;
  sandboxProfile?: string;
  permissionProfile?: string;
}

export function agentRoleDeclaration(agent: {
  sandbox?: string;
  permissionProfile?: string;
}): AgentRoleDeclaration {
  const declaration: AgentRoleDeclaration = {};
  if (agent.sandbox) declaration.sandboxProfile = agent.sandbox;
  if (agent.permissionProfile)
    declaration.permissionProfile = agent.permissionProfile;
  return declaration;
}

/**
 * Resolve what the session actually runs with.
 *
 * Precedence is explicit selection > agent declaration > nothing: a profile the
 * user picked by hand must survive the agent's own declaration, and an agent
 * that declares nothing simply contributes nothing.
 */
export function resolveEffectiveRole(
  selection: RoleSelection,
  declaration?: AgentRoleDeclaration,
): EffectiveRole {
  const role: EffectiveRole = {};
  if (selection.agentName) role.agentName = selection.agentName;
  const sandboxProfile =
    selection.sandboxProfile ?? declaration?.sandboxProfile;
  if (sandboxProfile) role.sandboxProfile = sandboxProfile;
  const permissionProfile =
    selection.permissionProfile ?? declaration?.permissionProfile;
  if (permissionProfile) role.permissionProfile = permissionProfile;
  return role;
}

/**
 * Adopt an agent.
 *
 * Selecting an agent is a full re-dress, so explicit profile overrides are
 * dropped: the agent's own declaration becomes the only source, which is what
 * users expect when they pick a different role.
 */
export function selectAgent(agentName: string): RoleSelection {
  return { agentName };
}

/** Clear the agent while keeping explicit profile selections. */
export function clearAgent(selection: RoleSelection): RoleSelection {
  return withField(selection, "agentName", undefined);
}

export function selectSandboxProfile(
  selection: RoleSelection,
  sandboxProfile: string | undefined,
): RoleSelection {
  return withField(selection, "sandboxProfile", sandboxProfile);
}

export function selectPermissionProfile(
  selection: RoleSelection,
  permissionProfile: string | undefined,
): RoleSelection {
  return withField(selection, "permissionProfile", permissionProfile);
}

export function isEmptyRole(selection: RoleSelection): boolean {
  return (
    selection.agentName === undefined &&
    selection.sandboxProfile === undefined &&
    selection.permissionProfile === undefined
  );
}

/** Footer status keys owned by this extension. */
export const ROLE_STATUS_KEYS = {
  role: "role",
  sandbox: "role-sandbox",
  permission: "role-permission",
} as const;

export type RoleStatusKey =
  (typeof ROLE_STATUS_KEYS)[keyof typeof ROLE_STATUS_KEYS];

export type RoleStatusProjection = Record<RoleStatusKey, string | undefined>;

/** Hide only profiles already implied by the adopted agent. */
export function projectRoleStatus(
  selection: RoleSelection,
  declaration: AgentRoleDeclaration = {},
): RoleStatusProjection {
  const { agentName, sandboxProfile, permissionProfile } = selection;
  return {
    [ROLE_STATUS_KEYS.role]: `👤 ${agentName ?? "none"}`,
    [ROLE_STATUS_KEYS.sandbox]:
      agentName && sandboxProfile === declaration.sandboxProfile
        ? undefined
        : `🛡️ ${sandboxProfile ?? "none"}`,
    [ROLE_STATUS_KEYS.permission]:
      agentName && permissionProfile === declaration.permissionProfile
        ? undefined
        : `🔑 ${permissionProfile ?? "none"}`,
  };
}

function withField<K extends keyof RoleSelection>(
  selection: RoleSelection,
  key: K,
  value: RoleSelection[K],
): RoleSelection {
  const next: RoleSelection = { ...selection };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}
