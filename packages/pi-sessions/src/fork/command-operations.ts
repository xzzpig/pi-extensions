import { renameArchived } from "./archive-entry.ts";
import { renameMounted } from "./storage/mounted-rename.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errorMessage, type SessionCtx } from "../commands.ts";
import type { SessionRecord } from "../types.ts";
import { beginMutation, type MutationResult } from "./mutation-log.ts";
import { clearLiteCache, forgetScanCache } from "./lite-session-info.ts";
import { renameSessionFile } from "../rename.ts";

export {
  inspectResumeTarget,
  resolveResumeTarget,
} from "./storage/mounted-resume.ts";

export function renameSession(
  pi: ExtensionAPI,
  ctx: SessionCtx,
  record: SessionRecord,
  name: string,
  onMutation?: (result: MutationResult) => void,
): boolean | Promise<boolean> {
  const next = name.trim();
  if (next === "") return false;
  if (
    record.archived &&
    !(
      record.archiveBackend?.descriptor.capabilities.rename ??
      !record.observation
    )
  ) {
    ctx.ui.notify("Restore this remote session before renaming", "warning");
    return false;
  }
  if (record.archiveBackend && !record.archiveBackend.renameSync) {
    return renameArchived(record, next).then(
      () => true,
      (error) => {
        ctx.ui.notify(
          `Failed to rename session: ${errorMessage(error)}`,
          "error",
        );
        return false;
      },
    );
  }
  const mutation = beginMutation();
  let refusedWithoutNotice = false;
  try {
    const host = {
      current: () => ctx.sessionManager.getSessionFile(),
      setName: (name: string) => pi.setSessionName(name),
    };
    const renamed = record.archiveBackend?.renameSync
      ? record.archiveBackend.renameSync(
          record,
          next,
          mutation,
          renameSessionFile,
          host,
        )
      : renameMounted(record, next, mutation, renameSessionFile, host);
    refusedWithoutNotice = !renamed;
    return renamed;
  } catch (error) {
    ctx.ui.notify(`Failed to rename session: ${errorMessage(error)}`, "error");
    return false;
  } finally {
    const result = mutation.endMutation();
    if (refusedWithoutNotice && result.refusal)
      ctx.ui.notify(
        `Failed to rename session: ${result.refusal === "invalid-destination" ? "Invalid session destination" : result.refusal}`,
        "warning",
      );
    if (result.mutationUncertain) {
      const affected = [...result.touched, ...result.writeIntents];
      if (affected.length) forgetScanCache(affected);
      else clearLiteCache();
    } else if (result.performed)
      forgetScanCache(
        result.partial
          ? [...result.touched, ...result.writeIntents]
          : result.touched,
      );
    onMutation?.(result);
  }
}
