/**
 * The Sandbox profiles the opsx workflow registers
 * (design D4, openspec change add-pi-openspec-x).
 *
 * The definitions are code constants registered into pi-sandbox's runtime
 * profile registry at extension init (see index.ts); registration is
 * in-memory for the session lifetime and never writes a user's sandbox.json.
 * Resolution order is user configuration > runtime registration, so an
 * operator can pin or refine any of these names by defining the same profile
 * in sandbox.json.
 *
 * For planning, implementation and review, allowRead is the whole project (".").
 * Exploration only nominates an empty configured write list. Every profile keeps inheriting
 * the operator's baseline (inheritGlobalConfig defaults to true, so the
 * configured deny lists stay in force): only the write boundary differs
 * per role.
 */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  probeSandboxDependency,
  readAppliedSandboxPolicy,
  SANDBOX_DEPENDENCY,
} from "./dependencies.ts";
import type { SandboxProfileDefinition } from "@xzzpig/pi-sandbox";

import {
  loadOpsxConfig,
  DEFAULT_AGENT_ALLOW_WRITE,
  DEFAULT_PLANNER_ALLOW_WRITE,
  DEFAULT_REVIEWER_ALLOW_WRITE,
  type OpsxConfig,
} from "./config.ts";

export const EXPLORE_PROFILE = "opsx-explore";

/** Do not fall back to Pi's unwrapped bash or an unrelated tool override. */
export function sandboxBashRegistered(pi: ExtensionAPI) {
  const source = pi.getAllTools().find(({ name }) => name === "bash")
    ?.sourceInfo.path;
  if (!source || !path.isAbsolute(source)) return false;
  const entry = realpathSync(source);
  if (path.basename(entry) !== "index.ts") return false;
  const manifest = JSON.parse(
    readFileSync(path.join(path.dirname(entry), "package.json"), "utf8"),
  ) as { name?: string };
  return manifest.name === SANDBOX_DEPENDENCY;
}

/** Project-wide read access, shared by all three profiles. */
const PROJECT_WIDE_READ = ["."];

/** The configured write list, or the role default; always a fresh array. */
function writeAllowList(
  configured: string[] | undefined,
  fallback: string[],
): string[] {
  return [...(configured ?? fallback)];
}

/**
 * Build the opsx profile definitions from the configuration surface.
 * Each OpsxConfig allow-write list overrides its role's default when present.
 */
export function buildSandboxProfiles(
  config: OpsxConfig = {},
): Record<string, SandboxProfileDefinition> {
  return {
    [EXPLORE_PROFILE]: { filesystem: { allowWrite: [] } },
    "opsx-planner": {
      filesystem: {
        allowRead: [...PROJECT_WIDE_READ],
        allowWrite: writeAllowList(
          config.plannerAllowWrite,
          DEFAULT_PLANNER_ALLOW_WRITE,
        ),
      },
    },
    "opsx-agent": {
      filesystem: {
        allowRead: [...PROJECT_WIDE_READ],
        allowWrite: writeAllowList(
          config.agentAllowWrite,
          DEFAULT_AGENT_ALLOW_WRITE,
        ),
      },
    },
    // No allowWrite override: the operator decides where source edits are allowed.
    "opsx-worker": {
      filesystem: {
        allowRead: [...PROJECT_WIDE_READ],
        denyWrite: ["openspec"],
      },
    },
    "opsx-reviewer": {
      filesystem: {
        allowRead: [...PROJECT_WIDE_READ],
        allowWrite: writeAllowList(
          config.reviewerAllowWrite,
          DEFAULT_REVIEWER_ALLOW_WRITE,
        ),
      },
    },
  };
}

/** Loaded by native children before pi-sandbox handles session_start. */
export default async function registerChildProfiles(pi: ExtensionAPI) {
  const { module, reason } = await probeSandboxDependency();
  if (!module) throw new Error(reason);
  const profiles = buildSandboxProfiles(loadOpsxConfig());
  module.registerSandboxProfiles({
    "opsx-worker": profiles["opsx-worker"]!,
    "opsx-reviewer": profiles["opsx-reviewer"]!,
  });
  // A same-name user profile wins. Do not treat its name as proof of isolation.
  pi.on("tool_call", (event, ctx) => {
    if (!["bash", "edit", "write"].includes(event.toolName)) return;
    const session = ctx.sessionManager.getSessionId();
    try {
      const policy = readAppliedSandboxPolicy(
        session,
        module.getSandboxService(session),
      );
      if (
        policy.filesystemEnforced &&
        policy.selectedProfile === "opsx-worker" &&
        policy.writeBoundary.denyWrite.includes(
          path.resolve(ctx.cwd, "openspec"),
        )
      )
        return;
    } catch {
      /* Missing or stale public snapshot: refuse the write below. */
    }
    return {
      block: true,
      reason:
        "OPSX worker requires an active opsx-worker sandbox denying writes to openspec/.",
    };
  });
}

/** An operator may opt out of this additional denial, never of required isolation. */
export async function protectRequirements(
  ctx: Partial<
    Pick<
      import("@earendil-works/pi-coding-agent").ExtensionContext,
      "hasUI" | "ui"
    >
  >,
  file: string,
  sandbox?: import("@xzzpig/pi-sandbox").SandboxService,
) {
  const active = () => {
    const p = sandbox?.getPolicySnapshot();
    return p?.filesystemEnforced && p.writeBoundary.denyWrite.includes(file);
  };
  if (active()) return;
  let release;
  if (
    sandbox?.getPolicySnapshot().filesystemEnforced &&
    !/[*?\[\]]/.test(file)
  ) {
    try {
      release = await sandbox.denyWriteTemporarily?.(file);
    } catch {
      // The owning mode separately rechecks its mandatory base isolation.
    }
    if (release && active()) return release;
    if (release) await release();
  }
  if (
    !ctx.hasUI ||
    !(await ctx.ui?.confirm(
      "需求文件保护未确认",
      `无法确认 Sandbox 拒绝模型直接改写 ${file}，本次仍继续吗？`,
    ))
  )
    throw new Error("无法确认 requirements.md 保护，未授权继续。");
}
