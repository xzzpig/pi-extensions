import { describe, expect, it } from "vitest";

import {
  agentRoleDeclaration,
  clearAgent,
  isEmptyRole,
  projectRoleStatus,
  resolveEffectiveRole,
  selectAgent,
  selectPermissionProfile,
  selectSandboxProfile,
  type RoleSelection,
} from "../src/state.ts";

describe("role selection", () => {
  it("starts empty", () => {
    expect(isEmptyRole({})).toBe(true);
    expect(isEmptyRole({ agentName: "worker" })).toBe(false);
  });

  it("drops explicit profile overrides when a new agent is adopted", () => {
    const withProfiles: RoleSelection = {
      sandboxProfile: "strict",
      permissionProfile: "locked",
    };

    const next = selectAgent("worker");

    expect(next).toEqual({ agentName: "worker" });
    // The previous selection is untouched: callers replace, never mutate.
    expect(withProfiles).toEqual({
      sandboxProfile: "strict",
      permissionProfile: "locked",
    });
    expect(
      resolveEffectiveRole(next, { sandboxProfile: "agent-declared" }),
    ).toEqual({
      agentName: "worker",
      sandboxProfile: "agent-declared",
    });
  });

  it("clears the agent while keeping explicit profile selections", () => {
    const selection = selectSandboxProfile(selectAgent("worker"), "strict");

    const cleared = clearAgent(selection);

    expect(cleared).toEqual({ sandboxProfile: "strict" });
  });

  it("sets and clears explicit profiles independently", () => {
    const withSandbox = selectSandboxProfile({}, "strict");
    expect(withSandbox).toEqual({ sandboxProfile: "strict" });

    const withBoth = selectPermissionProfile(withSandbox, "locked");
    expect(withBoth).toEqual({
      sandboxProfile: "strict",
      permissionProfile: "locked",
    });

    expect(selectSandboxProfile(withBoth, undefined)).toEqual({
      permissionProfile: "locked",
    });
    expect(selectPermissionProfile(withBoth, undefined)).toEqual({
      sandboxProfile: "strict",
    });
  });
});

describe("effective role resolution", () => {
  it("prefers an explicit selection over the agent declaration", () => {
    const effective = resolveEffectiveRole(
      { agentName: "worker", sandboxProfile: "explicit-sandbox" },
      {
        sandboxProfile: "declared-sandbox",
        permissionProfile: "declared-permission",
      },
    );

    expect(effective).toEqual({
      agentName: "worker",
      sandboxProfile: "explicit-sandbox",
      permissionProfile: "declared-permission",
    });
  });

  it("falls back to the agent declaration and then to nothing", () => {
    expect(
      resolveEffectiveRole(
        { agentName: "worker" },
        { sandboxProfile: "declared" },
      ),
    ).toEqual({
      agentName: "worker",
      sandboxProfile: "declared",
    });
    expect(resolveEffectiveRole({ agentName: "worker" })).toEqual({
      agentName: "worker",
    });
    expect(resolveEffectiveRole({})).toEqual({});
  });

  it("reads declarations from an agent config shape without inventing values", () => {
    expect(
      agentRoleDeclaration({ sandbox: "strict", permissionProfile: "locked" }),
    ).toEqual({
      sandboxProfile: "strict",
      permissionProfile: "locked",
    });
    expect(agentRoleDeclaration({})).toEqual({});
  });
});

describe("role footer status projection", () => {
  it("publishes three none entries when nothing is selected", () => {
    expect(projectRoleStatus({})).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });
  });

  it("names a single selected profile and leaves the others at none", () => {
    expect(projectRoleStatus({ sandboxProfile: "strict" })).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ strict",
      "role-permission": "🔑 none",
    });
    expect(projectRoleStatus({ permissionProfile: "locked" })).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });
  });

  it("names both selected profiles when no agent is adopted", () => {
    expect(
      projectRoleStatus({
        sandboxProfile: "strict",
        permissionProfile: "locked",
      }),
    ).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ strict",
      "role-permission": "🔑 locked",
    });
  });

  it("shows only the agent entry and withdraws the profile entries", () => {
    const projected = projectRoleStatus({ agentName: "worker" });

    expect(projected).toEqual({
      role: "👤 worker",
      "role-sandbox": undefined,
      "role-permission": undefined,
    });
    expect(Object.keys(projected)).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
    ]);
  });

  it("reveals only the profile that differs from the agent, including external clears", () => {
    const declaration = { sandboxProfile: "dev", permissionProfile: "locked" };
    expect(
      projectRoleStatus(
        { agentName: "worker", permissionProfile: "locked" },
        declaration,
      ),
    ).toEqual({
      role: "👤 worker",
      "role-sandbox": "🛡️ none",
      "role-permission": undefined,
    });
  });

  it("shows explicit overrides while an agent is adopted", () => {
    const selection = selectPermissionProfile(
      selectSandboxProfile(selectAgent("worker"), "strict"),
      "locked",
    );

    expect(projectRoleStatus(selection)).toEqual({
      role: "👤 worker",
      "role-sandbox": "🛡️ strict",
      "role-permission": "🔑 locked",
    });
  });

  it("restores three entries with remaining explicit selections after clearing the agent", () => {
    const selection = selectSandboxProfile(selectAgent("worker"), "strict");
    const cleared = clearAgent(selection);

    expect(projectRoleStatus(cleared)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ strict",
      "role-permission": "🔑 none",
    });
  });
});
