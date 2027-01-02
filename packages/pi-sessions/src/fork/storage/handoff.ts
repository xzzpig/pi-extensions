import { executionContext } from "./backend.ts";
import { sessionIdFromFile } from "../../paths.ts";
import { clearRemotePending } from "./remote-actions.ts";
import type {
  ArchiveContext,
  ArchiveItemResult,
  ArchivePlan,
  ArchiveRequest,
  ArchivedSessionRef,
  PayloadStore,
  SessionArchiveBackend,
} from "./backend.ts";
import { assertArchiveEntry } from "./backend.ts";
import { LiveSessionHandoff } from "./live-handoff.ts";

export interface PreparedItem {
  source: string | ArchivedSessionRef;
  check(context: ArchiveContext): Promise<void>;
  move(result: ArchiveItemResult, context: ArchiveContext): Promise<void>;
}

/** All members are checked before the first write, then individually before use. */
export async function prepareGroup(
  backendId: string,
  action: ArchiveRequest["action"],
  items: PreparedItem[],
  context: ArchiveContext,
): Promise<ArchivePlan> {
  const check = async (ctx: ArchiveContext) => {
    for (const item of items) {
      ctx.signal?.throwIfAborted();
      await item.check(ctx);
    }
  };
  await check(context);
  let used = false;
  return {
    backendId,
    action,
    async execute(extra) {
      const ctx = executionContext(context, extra);
      if (used) throw new Error("Archive plan already executed");
      used = true;
      await check(ctx);
      if (action === "archive")
        ctx.beforeWrite?.(items.map((item) => item.source as string));
      const results: ArchiveItemResult[] = items.map(({ source }) => ({
        source,
        status: "unattempted",
      }));
      for (const [index, item] of items.entries()) {
        const result = results[index]!;
        try {
          ctx.signal?.throwIfAborted();
          await item.move(result, ctx);
          result.status = "completed";
          delete result.stage;
          const completedPath =
            action === "archive" && typeof result.source === "string"
              ? result.source
              : result.installed;
          if (completedPath) {
            const id =
              index === 0 && ctx.pendingId !== undefined
                ? ctx.pendingId
                : sessionIdFromFile(completedPath);
            const failure = clearRemotePending(id);
            if (failure) {
              result.pendingFailure = `${completedPath}: ${failure}`;
              if (action === "archive") break;
            }
          }
        } catch (error) {
          result.status =
            result.published || result.installed || result.residuals?.length
              ? "partial"
              : "failed";
          result.error = error instanceof Error ? error.message : String(error);
          break;
        }
        ctx.progress?.(index + 1, items.length);
      }
      return results;
    },
  };
}

/** Compose logical storage with the shared live side. Publication resolves only after complete acceptance. */
export function withLiveHandoff(
  store: PayloadStore,
  live = new LiveSessionHandoff(),
): SessionArchiveBackend {
  return {
    descriptor: store.descriptor,
    hasLiveTwin: live.hasTwin.bind(live),
    listSessions: store.listSessions.bind(store),
    getSession: store.getSession.bind(store),
    readSession: store.readSession.bind(store),
    findParentCandidates: store.findParentCandidates.bind(store),
    rename: store.descriptor.capabilities.rename
      ? store.rename?.bind(store)
      : undefined,
    async prepare(request, context = {}) {
      const items: PreparedItem[] = [];
      const destinations = new Set<string>();
      function reserve(key: string) {
        if (destinations.has(key))
          throw new Error(`Conflicting group target: ${key}`);
        destinations.add(key);
      }
      if (request.action === "archive") {
        const claimed = new Set<string>();
        for (const source of request.sources) {
          context.signal?.throwIfAborted();
          const staged = live.source(source, request.protect, claimed);
          reserve(staged.payload.metadata.origin);
          items.push({
            source,
            async check(ctx) {
              ctx.checkSource?.(source);
              staged.check();
              await store.checkTarget(staged.payload.metadata, ctx);
            },
            async move(result, ctx) {
              staged.check();
              result.stage = "publish";
              const entry = await store.publish(staged.payload, ctx);
              result.published = entry.ref;
              try {
                assertArchiveEntry(entry);
                if (entry.integrity !== "valid")
                  throw new Error("Archive publication not confirmed");
                ctx.signal?.throwIfAborted();
                result.stage = "cleanup";
                staged.cleanup();
              } catch (error) {
                result.residuals = [source];
                throw error;
              }
            },
          });
        }
      } else {
        for (const ref of request.records) {
          context.signal?.throwIfAborted();
          if (ref.backendId !== store.descriptor.id)
            throw new Error("Archive library changed");
          reserve(JSON.stringify([ref.backendId, ref.key]));
          const target =
            request.action === "restore"
              ? live.target(await store.payload(ref, context))
              : undefined;
          target?.targets.forEach(reserve);
          const check = async (ctx: ArchiveContext) => {
            const current = await store.getSession(ref, ctx);
            assertArchiveEntry(current, ref);
            target?.check();
          };
          items.push({
            source: ref,
            check,
            async move(result, ctx) {
              await check(ctx);
              if (target) {
                try {
                  result.stage = "install";
                  result.installedIdentity = await target.install(ctx.signal);
                  result.installed = target.path;
                } catch (error) {
                  result.residuals = target.installed;
                  throw error;
                }
              }
              try {
                ctx.signal?.throwIfAborted();
                result.stage = target ? "cleanup" : "delete";
                await store.remove(ref, ctx); // Conditional on the original revision.
              } catch (error) {
                if (target) result.residuals = [ref.key];
                throw error;
              }
            },
          });
        }
      }
      return prepareGroup(store.descriptor.id, request.action, items, context);
    },
  };
}
