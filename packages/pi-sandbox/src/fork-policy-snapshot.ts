/** Fork-only read-only policy projection; never enables or selects a policy. */
import type { ISandboxManager } from "@xzzpig/sandbox-runtime";
import {
  getSandboxService,
  registerSandboxService,
  type SandboxService,
} from "./service.ts";

export interface SandboxPolicySnapshot {
  readonly version: 1;
  readonly sessionId: string;
  readonly generation: number;
  readonly selectedProfile?: string;
  readonly initialized: boolean;
  readonly filesystemEnforced: boolean;
  readonly startupError?: string;
  readonly writeBoundary: {
    readonly allowWrite: readonly string[];
    readonly denyWrite: readonly string[];
  };
}
interface PolicyState {
  enabled: boolean;
  initialized: boolean;
  selectedProfile: string | undefined;
  startupError: string | undefined;
}

export function createPolicySnapshotController(state: () => PolicyState) {
  let generation = 0;
  let pending = 0;
  let failed = false;
  let runtimeInitialized = false;
  let resetNeeded = false;
  let manager: ISandboxManager | undefined;
  let binding: { sessionId: string; alive: boolean } | undefined;
  const changed = () => {
    generation += 1;
  };

  const observe = (runtime: ISandboxManager): ISandboxManager => {
    if (manager) throw new Error("Policy snapshot manager is already bound");
    manager = runtime;
    const initialize: ISandboxManager["initialize"] = async (...args) => {
      runtimeInitialized = false;
      resetNeeded = true;
      pending += 1;
      changed();
      try {
        await runtime.initialize(...args);
        failed = false;
        runtimeInitialized = true;
        resetNeeded = true;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        pending -= 1;
        changed();
      }
    };
    const updateConfig: ISandboxManager["updateConfig"] = (...args) => {
      resetNeeded = true;
      changed();
      try {
        runtime.updateConfig(...args);
        failed = false;
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const reset: ISandboxManager["reset"] = async () => {
      runtimeInitialized = false;
      pending += 1;
      changed();
      try {
        await runtime.reset();
        runtimeInitialized = false;
        failed = false;
        resetNeeded = false;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        pending -= 1;
        changed();
      }
    };
    // Bind untouched methods to their original receiver (including class-backed runtimes).
    return new Proxy(runtime, {
      get(target, key) {
        if (key === "initialize") return initialize;
        if (key === "updateConfig") return updateConfig;
        if (key === "reset") return reset;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  const publish = (
    sessionId: string,
    service: Omit<SandboxService, "getPolicySnapshot">,
    notify?: (sessionId: string) => void,
  ): (() => void) => {
    const owner = { sessionId, alive: true };
    binding = owner;
    changed();
    const announce = () => {
      try {
        if (typeof sessionId === "string" && sessionId.trim() && owner.alive && getSandboxService(sessionId) === published) notify?.(sessionId);
      } catch {
        // Display observers cannot reject a successful profile selection.
      }
    };
    const published: SandboxService = Object.freeze({
      ...service,
      async setProfile(name: string | undefined) {
        try {
          return await service.setProfile(name);
        } finally {
          // A picker may have observed the tentative value before rollback.
          announce();
        }
      },
      getPolicySnapshot: (): SandboxPolicySnapshot => {
        if (
          !owner.alive ||
          binding !== owner ||
          getSandboxService(owner.sessionId) !== published
        )
          throw new Error("Sandbox policy snapshot session is inactive");
        const current = state();
        // Read the runtime's APPLIED config, not freshly edited config files.
        const config = manager?.getConfig();
        const initialized =
          runtimeInitialized &&
          !!config &&
          current.enabled &&
          current.initialized &&
          pending === 0 &&
          !failed &&
          !current.startupError;
        const writes = initialized ? manager?.getFsWriteConfig() : undefined;
        return Object.freeze({
          version: 1,
          sessionId: owner.sessionId,
          generation,
          ...(current.selectedProfile === undefined
            ? {}
            : { selectedProfile: current.selectedProfile }),
          initialized,
          filesystemEnforced:
            initialized &&
            config?.filesystem !== undefined &&
            config.filesystem.disabled !== true,
          // Raw initialization errors can include configuration/credential text.
          ...(failed || current.startupError
            ? {
                startupError: "Sandbox initialization or policy update failed.",
              }
            : {}),
          writeBoundary: Object.freeze({
            allowWrite: Object.freeze([...(writes?.allowOnly ?? [])]),
            denyWrite: Object.freeze([...(writes?.denyWithinAllow ?? [])]),
          }),
        });
      },
    });
    const unregister = registerSandboxService(sessionId, published);
    announce();
    return () => {
      owner.alive = false;
      unregister();
      if (binding === owner) binding = undefined;
      changed();
    };
  };
  return { observe, publish, changed, needsReset: () => resetNeeded };
}
