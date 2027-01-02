import type { SessionRecord } from "../types.ts";
import type { SessionCtx } from "../commands.ts";
import type { MutationScope } from "./mutation-log.ts";
import type {
  MountedAction,
  SessionArchiveBackend,
} from "./storage/backend.ts";
import { createArchiveBackend } from "./storage/factory.ts";
import { toggleSelection as toggleGroup } from "./archive-entry.ts";

export function selectionBackend(record: SessionRecord): SessionArchiveBackend {
  const backend =
    record.archiveBackend ?? record.archiveTarget ?? createArchiveBackend();
  if (
    record.archiveRef &&
    record.archiveRef.backendId !== backend.descriptor.id
  )
    throw new Error("Archive library changed");
  return backend;
}
export async function toggleSelection(
  ctx: SessionCtx,
  record: SessionRecord,
  mutation: MutationScope,
  defer: () => boolean,
  interactive?: MountedAction["interactive"],
) {
  const backend = selectionBackend(record);
  if (backend.toggleMounted)
    return backend.toggleMounted(
      {
        record,
        current: ctx.sessionManager.getSessionFile(),
        mutation,
        interactive,
      },
      defer,
    );
  return toggleGroup(ctx, record, mutation, defer);
}
