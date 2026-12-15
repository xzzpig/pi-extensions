import { isAbsolute } from "node:path";
import type { SandboxConfig } from "./config.ts";

/** Temporary additive denials never change the operator's profile or permissions on disk. */
export function createWriteGuards(refresh: () => Promise<void>) {
  const guards = new Map<symbol, string>();
  return {
    clear: () => guards.clear(),
    apply(config: SandboxConfig): SandboxConfig {
      if (!guards.size || !config.filesystem) return config;
      return {
        ...config,
        filesystem: {
          ...config.filesystem,
          denyWrite: [...new Set([...(config.filesystem.denyWrite ?? []), ...guards.values()])],
        },
      };
    },
    async acquire(target: string) {
      if (!isAbsolute(target) || /[*?\[\]\0]/.test(target)) {
        throw new Error("Expected a literal absolute write-denial path.");
      }
      const token = Symbol();
      guards.set(token, target);
      try {
        await refresh();
      } catch (error) {
        guards.delete(token);
        throw error;
      }
      return async () => {
        if (!guards.delete(token)) return;
        try {
          await refresh();
        } catch (error) {
          guards.set(token, target);
          throw error;
        }
      };
    },
  };
}
