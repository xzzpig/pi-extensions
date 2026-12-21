import type { PolicyScope } from "#src/config/policy-loader";
import type { FlatPermissionConfig } from "#src/types";
import type { ProfilePermissionConfig, ScopeConfig } from "#src/types";
import { mergeFlatPermissions } from "./permission-merge";

/**
 * Fork: resolution of the selected permission profile into the scope object
 * the permission-manager merge consumes.
 *
 * Extracted from `PermissionManager.resolvePermissions` so the manager keeps
 * its upstream shape (loader calls, scope merge, cache); this module owns the
 * fork's profile-scope insertion between the project and agent scopes.
 */

/** The profile-selection sources and the registries the selection is looked up in. */
export interface ProfileScopeSelection {
  /**
   * Launcher-provided selection: the live env value, or the value frozen for
   * a child session by the permission-manager's env-profile snapshot.
   */
  readonly envProfileName: string | undefined;
  /** The project agent file's `permission-profile:` selection, if any. */
  readonly projectAgentProfileName: string | undefined;
  /** The global agent file's `permission-profile:` selection, if any. */
  readonly agentProfileName: string | undefined;
  /** The global scope's named-profiles registry, if any. */
  readonly profiles: ScopeConfig["profiles"];
  readonly globalLocalProfiles?: ScopeConfig["profiles"];
  readonly projectLocalProfiles?: ScopeConfig["profiles"];
  /**
   * The project scope's named-profiles registry, if any.
   *
   * Project profiles only exist for a trusted project: the policy loader
   * withholds the project cwd when the project is untrusted (#644), so
   * callers that resolve through that loader naturally pass `undefined` here.
   * `projectTrusted` is an explicit second gate for callers that hold both
   * values independently.
   */
  readonly projectProfiles?: ScopeConfig["profiles"];
  /**
   * Explicit project-trust assertion. `false` forces `projectProfiles` to
   * behave as empty regardless of its value; `true`/omitted trusts the passed
   * registry. Defaults to `true` for caller compatibility.
   */
  readonly projectTrusted?: boolean;
}

/**
 * The resolved profile scope, plus the selection name when it failed closed.
 *
 * Project entries are combined with the global same-named profile at the
 * `(surface, pattern)` level (project wins per pattern, unmentioned patterns
 * keep the global value) when both exist and the project is trusted.
 */
export interface ProfileScopeResolution {
  /**
   * The merged profile's scope — `{ permission }` when the profile resolved to
   * a non-empty ruleset, `{ invalid: true }` when it failed closed; `undefined`
   * when no profile is selected at all.
   */
  readonly profileScope: ScopeConfig | undefined;
  /**
   * The selected name when the profile scope failed closed (unknown name or
   * empty ruleset), so the fail-closed notice can name it; else `undefined`.
   */
  readonly invalidProfileName: string | undefined;
}

/**
 * Resolve the selected profile into its merged scope object and fail-closed
 * name.
 *
 * Compatible thin wrapper over {@link resolveProfileScopes}: folds the ordered
 * two-layer scopes (global below, trusted project above) back into the single
 * merged scope the legacy call site consumes.
 */
export function resolveProfileScope(
  selection: ProfileScopeSelection,
): ProfileScopeResolution {
  const { scopes, invalidProfileName } = resolveProfileScopes(selection);
  if (invalidProfileName !== undefined) {
    return { profileScope: { invalid: true }, invalidProfileName };
  }
  if (scopes.length === 0) {
    return { profileScope: undefined, invalidProfileName: undefined };
  }
  // Fold low→high: each layer's permission overrides the previous per pattern.
  let merged: FlatPermissionConfig = {};
  let hasRules = false;
  for (const [, scope] of scopes) {
    if (scope.permission) {
      merged = mergeFlatPermissions(merged, scope.permission);
      hasRules = true;
    }
  }
  return {
    profileScope:
      hasRules && Object.keys(merged).length > 0
        ? { permission: merged }
        : { invalid: true },
    invalidProfileName: undefined,
  };
}

/** Merge-order label for each profile scope layer, lowest precedence first. */
export type ProfileScopeOrigin = "profile-global" | "profile-global-local" | "profile-project" | "profile-project-local";

/** The two-layer profile resolution the permission-manager merge consumes. */
export interface ProfileScopesResolution {
  readonly profileName: string | undefined;
  /**
   * Ordered scope entries (lowest → highest precedence): the global same-named
   * profile first, then the trusted project same-named profile. Spread into
   * `mergeScopesWithOrigins` so each layer keeps its own origin.
   */
  readonly scopes: readonly (readonly [ProfileScopeOrigin, ScopeConfig])[];
  /**
   * The selected name when no layer resolved (unknown name or empty ruleset),
   * so the fail-closed notice can name it; else `undefined`.
   */
  readonly invalidProfileName: string | undefined;
  /**
   * Operator warnings collected during resolution — currently the
   * «N project profiles not applied (project untrusted)» notice.
   */
  readonly warnings: readonly string[];
}

/**
 * Resolve the selected profile into its two ordered scope layers and
 * fail-closed name.
 *
 * The launcher env wins — it carries the validated selection of the effective
 * agent definition — then the project agent file, then the global agent file
 * (the same precedence the scopes themselves have).
 *
 * When a trusted project defines a same-named profile, both layers are
 * returned (global first, project second) so the caller's scope merge folds
 * the project patterns over the global ones while tracking each layer's
 * origin. An untrusted project contributes no project layer, and its registry
 * existence is reported as a warning with the profile count.
 *
 * Unknown name or empty rulesets fail this scope closed: the agent must never
 * silently run without the intended policy (an unknown name must not degrade
 * to the unselected baseline, and an empty profile is an operator mistake).
 */
export function resolveProfileScopes(
  selection: ProfileScopeSelection,
): ProfileScopesResolution {
  const profileName =
    selection.envProfileName ??
    selection.projectAgentProfileName ??
    selection.agentProfileName;

  const warnings: string[] = [];
  if (
    selection.projectTrusted === false &&
    selection.projectProfiles !== undefined &&
    Object.keys(selection.projectProfiles).length > 0
  ) {
    const count = Object.keys(selection.projectProfiles).length;
    warnings.push(
      `Project defines ${count} permission profile${count === 1 ? "" : "s"} that ${count === 1 ? "was" : "were"} not applied (project is not trusted).`,
    );
  }

  if (!profileName) {
    return { profileName, scopes: [], invalidProfileName: undefined, warnings };
  }

  const globalScope = scopeFromProfile(selection.profiles?.[profileName]);
  const projectScope =
    selection.projectTrusted === false
      ? undefined
      : scopeFromProfile(selection.projectProfiles?.[profileName]);

  const scopes: (readonly [ProfileScopeOrigin, ScopeConfig])[] = [];
  if (globalScope) scopes.push(["profile-global", globalScope]);
  const globalLocal = scopeFromProfile(selection.globalLocalProfiles?.[profileName]);
  if (globalLocal) scopes.push(["profile-global-local", globalLocal]);
  if (projectScope) scopes.push(["profile-project", projectScope]);
  const projectLocal = selection.projectTrusted === false ? undefined : scopeFromProfile(selection.projectLocalProfiles?.[profileName]);
  if (projectLocal) scopes.push(["profile-project-local", projectLocal]);

  if (scopes.length === 0) {
    return { profileName, scopes, invalidProfileName: profileName, warnings };
  }
  return { profileName, scopes, invalidProfileName: undefined, warnings };
}

/** A profile's scope, or `undefined` when it has no non-empty ruleset. */
function scopeFromProfile(
  profile: ProfilePermissionConfig | undefined,
): ScopeConfig | undefined {
  const permission = profile?.permission;
  return permission !== undefined && Object.values(permission).some(value => typeof value === "string" || (value && Object.keys(value).length > 0))
    ? { permission }
    : undefined;
}

/** Insert profile layers after file policy and before agent frontmatter. */
export function insertProfileScopes(input: readonly PolicyScope[], envProfileName: string | undefined, projectTrusted: boolean) {
  const files = new Map(input.map(scope => [scope.name, scope]));
  const config = (name: PolicyScope["name"]): ScopeConfig => files.get(name)?.config ?? {};
  const resolved = resolveProfileScopes({
    envProfileName, projectTrusted,
    agentProfileName: config("agent").profileName,
    projectAgentProfileName: projectTrusted ? config("project-agent").profileName : undefined,
    profiles: config("global").profiles,
    globalLocalProfiles: config("global-local").profiles,
    projectProfiles: config("project").profiles,
    projectLocalProfiles: config("project-local").profiles,
  });
  const layers: PolicyScope[] = [];
  for (const [name, profile] of resolved.scopes) {
    const source = input.find(scope => `profile-${scope.name}` === name);
    if (source?.file) layers.push({ name, config: profile, file: source.file, floorsWhenInvalid: true });
  }
  const scopes = [...input];
  const index = scopes.findIndex(scope => scope.name === "agent" || scope.name === "project-agent");
  scopes.splice(index < 0 ? scopes.length : index, 0, ...layers);
  return { ...resolved, scopes };
}
