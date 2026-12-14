import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { ArchiveFilter, Scope, SessionRecord } from "../types.ts";
import { archiveRoot, sessionsRoot } from "../paths.ts";
import { loadSessions } from "../sessions.ts";
import { PickerState } from "../picker-state.ts";
import { SessionPicker } from "../picker.ts";
import {
  capturedPaths,
  deleteSession,
  errorMessage,
  publishedIdentityMatches,
  renameSession,
  sourcesForFilter,
  toggleArchive,
} from "../commands.ts";
import { regularSession } from "./file-identity.ts";
import { invalidateCatalog } from "./catalog-invalidation.ts";
import {
  assertDistinctSessionRoots,
  SessionCatalog,
  SessionRootsOverlapError,
} from "./session-catalog.ts";
import { FullTextStore, canFullText } from "./full-text.ts";
import { subscribeMutations } from "./mutation-events.ts";
import { planSubtree } from "./subtree-plan.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import type { MutationResult } from "./mutation-log.ts";

/** The terminal picker; resolves to the chosen record, or null when cancelled. */
export async function pickInTui(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: SessionRecord[],
  filter: ArchiveFilter | undefined,
): Promise<SessionRecord | null> {
  return ctx.ui.custom<SessionRecord | null>(
    (tui, theme, keybindings, done) => {
      const state = new PickerState(
        records,
        ctx.sessionManager.getSessionFile(),
        ctx.cwd,
        (record, kind) => {
          if (!publishedIdentityMatches(record))
            return { kind: "refused", reason: "invalid-destination" };
          const current = ctx.sessionManager.getSessionFile();
          return planSubtree(
            record.info.path,
            kind,
            current === undefined ? [] : [current],
            current,
            record.physicalIdentity,
          );
        },
      );
      if (filter !== undefined) state.setArchiveFilter(filter);
      state.beginLoading();
      const catalog = new SessionCatalog();
      const texts = new FullTextStore();
      let picker: SessionPicker | undefined;
      let publishedRecords = records;
      let catalogComplete = false;
      let textController: AbortController | undefined;
      let textToken = 0;
      let currentRange = `${state.scope}:${state.archiveFilter}`;
      const inFlight = new Set<string>();
      const attempted = new Set<string>();
      const textKey = (record: SessionRecord): string => {
        const i = record.physicalIdentity;
        return `${record.info.path}\0${i?.realPath}\0${i?.dev}\0${i?.ino}\0${i?.size}\0${i?.mtimeMs}`;
      };
      const project = (): void => {
        state.setRecords(texts.project(publishedRecords, state.fullText));
      };
      const stopText = (): void => {
        textToken++;
        textController?.abort();
        textController = undefined;
        inFlight.clear();
        attempted.clear();
        texts.clear();
        project();
        picker?.releaseRenderedRows();
      };
      const pumpText = (): void => {
        if (closed || !state.fullText || !textController) return;
        for (const record of publishedRecords) {
          if (inFlight.size >= 10) break;
          const key = textKey(record);
          if (texts.has(record) || inFlight.has(key) || attempted.has(key))
            continue;
          inFlight.add(key);
          attempted.add(key);
          const token = textToken,
            controller = textController,
            epoch = texts.epoch;
          void texts
            .scan(record, {
              signal: controller.signal,
              requestId: `picker-text-${token}`,
            })
            .then(() => {
              if (
                closed ||
                token !== textToken ||
                controller.signal.aborted ||
                epoch !== texts.epoch
              )
                return;
              // Completion can remove a duplicate winner while its body scan
              // is in flight; do not let that late scan repopulate the cache.
              if (catalogComplete) texts.prune(publishedRecords);
              project();
              tui.requestRender();
            })
            .catch((error) => {
              if (
                !closed &&
                token === textToken &&
                !controller.signal.aborted
              ) {
                ctx.ui.notify(
                  `Full-text search failed: ${errorMessage(error)}`,
                  "warning",
                );
                if (error instanceof SessionRootsOverlapError) {
                  if (state.fullText) state.toggleFullText();
                  stopText();
                  tui.requestRender();
                }
              }
            })
            .finally(() => {
              if (token !== textToken) return;
              inFlight.delete(key);
              if (epoch !== texts.epoch) attempted.delete(key);
              pumpText();
            });
        }
      };
      const consumeMutation = (
        result: MutationResult,
        physical: readonly string[] = [],
      ): void => {
        invalidateCatalog(catalog, result, physical);
        const previousEpoch = texts.epoch;
        texts.applyMutation(result);
        if (texts.epoch !== previousEpoch) {
          attempted.clear();
          project();
          pumpText();
        }
      };
      const unsubscribeMutations = subscribeMutations((result) => {
        if (!closed) {
          consumeMutation(result);
          if (result.performed || result.mutationUncertain) reload(state.scope);
        }
      });
      let mounted = false;
      let closed = false;
      const frameWaiters = new Set<() => void>();
      const waitForFrame = (signal: AbortSignal): Promise<void> =>
        new Promise((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const finish = (): void => {
            clearTimeout(timer);
            frameWaiters.delete(finish);
            signal.removeEventListener("abort", finish);
            resolve();
          };
          frameWaiters.add(finish);
          signal.addEventListener("abort", finish, { once: true });
          timer = setTimeout(finish, 250);
          if (signal.aborted) finish();
        });

      let loadToken = 0;
      let loadController: AbortController | undefined;
      const reload = (scope: Scope): void => {
        const range = `${scope}:${state.archiveFilter}`;
        if (range !== currentRange) {
          currentRange = range;
          stopText();
          publishedRecords = [];
          project();
          if (state.fullText) textController = new AbortController();
        }
        const token = ++loadToken;
        catalogComplete = false;
        loadController?.abort();
        const controller = new AbortController();
        loadController = controller;
        state.beginLoading();
        // A same-range reload must keep the just-updated snapshot visible.
        state.setRecords(texts.project(publishedRecords, state.fullText));
        tui.requestRender();
        const archiveFilter = state.archiveFilter;
        const sources = sourcesForFilter(archiveFilter);
        void loadSessions(scope, ctx.cwd, {
          catalog,
          sources,
          archiveFilter,
          onWarning: (message) => {
            if (token === loadToken && !controller.signal.aborted)
              ctx.ui.notify(message, "warning");
          },
          signal: controller.signal,
          onProgress: async (next, progress) => {
            if (token !== loadToken || state.scope !== scope) return;
            publishedRecords = next;
            project();
            pumpText();
            state.setLoadingProgress(
              progress.loaded,
              progress.total,
              progress.phase,
            );
            // Progress is per slug, so even a locally complete batch can be
            // intermediate for the overall multi-slug request.
            const frame = next.length
              ? waitForFrame(controller.signal)
              : undefined;
            tui.requestRender();
            if (frame) await frame;
          },
        })
          .then((next) => {
            if (token !== loadToken || state.scope !== scope) return;
            publishedRecords = next;
            catalogComplete = true;
            texts.prune(next);
            state.finishLoading(texts.project(next, state.fullText));
            pumpText();
            tui.requestRender();
          })
          .catch((error) => {
            if (token !== loadToken || controller.signal.aborted) return;
            state.failLoading();
            tui.requestRender();
            ctx.ui.notify(
              `Failed to reload sessions: ${errorMessage(error)}`,
              "error",
            );
          });
      };
      const finish = (value: SessionRecord | null): void => {
        // Invalidate the in-flight load before aborting so its rejection does
        // not surface as an error after the picker has closed.
        closed = true;
        unsubscribeMutations();
        stopText();
        loadToken++;
        loadController?.abort();
        for (const wake of frameWaiters) wake();
        done(
          value
            ? {
                ...value,
                info: { ...value.info, allMessagesText: value.titleText ?? "" },
              }
            : null,
        );
      };

      picker = new SessionPicker({
        state,
        theme,
        tui,
        keybindings,
        canAct: (record) => {
          const valid =
            publishedIdentityMatches(record) &&
            regularSession(
              record.info.path,
              record.archived ? archiveRoot() : sessionsRoot(),
            );
          if (!valid) ctx.ui.notify("Invalid session destination", "warning");
          return valid;
        },
        onRender: () => {
          for (const wake of frameWaiters) wake();
          if (!mounted) {
            mounted = true;
            queueMicrotask(() => {
              if (!closed) reload(state.scope);
            });
          }
        },
        onResume: (record) => finish(record),
        onCancel: () => finish(null),
        onTextModeChange: (enabled) => {
          if (!enabled) {
            stopText();
            return;
          }
          try {
            assertDistinctSessionRoots();
            if (!canFullText())
              throw new Error(
                "Safe full-text search is unavailable on this host",
              );
          } catch (error) {
            state.toggleFullText();
            stopText();
            ctx.ui.notify(
              `Full-text search unavailable: ${errorMessage(error)}`,
              "warning",
            );
            return;
          }
          textToken++;
          textController = new AbortController();
          attempted.clear();
          pumpText();
        },
        onQueryChange: () => {
          if (state.fullText) pumpText();
        },
        onToggleArchive: (record) => {
          const physical = capturedPaths(record);
          let changed = false;
          void toggleArchive(pi, ctx, record, (result) => {
            changed = result.performed || result.mutationUncertain;
            consumeMutation(result, physical);
          })
            .then(() => {
              if (changed) reload(state.scope);
            })
            .catch((error) =>
              ctx.ui.notify(
                `Failed to archive session: ${errorMessage(error)}`,
                "error",
              ),
            );
        },
        onRename: (record, name) => {
          const physical = capturedPaths(record);
          let changed = false;
          const renamed = renameSession(pi, ctx, record, name, (result) => {
            changed = result.performed || result.mutationUncertain;
            consumeMutation(result, physical);
          });
          if (renamed) {
            publishedRecords = publishedRecords.map((item) =>
              item.info.path === record.info.path
                ? { ...item, info: { ...item.info, name: name.trim() } }
                : item,
            );
            project();
            tui.requestRender();
          }
          if (changed) reload(state.scope);
        },
        onDelete: (record) => {
          const physical = capturedPaths(record);
          let changed = false;
          deleteSession(ctx, record, (result) => {
            changed = result.performed || result.mutationUncertain;
            consumeMutation(result, physical);
          });
          if (changed) reload(state.scope);
        },
        onLoadingAction: () =>
          ctx.ui.notify(
            "Please wait for sessions to finish loading",
            "warning",
          ),
        onPlanRefused: (reason) =>
          ctx.ui.notify(
            reason === "invalid-destination"
              ? hostCapabilities().jsonl
                ? "Invalid session destination"
                : "Safe session discovery is unavailable on this host"
              : reason === "live-exists"
                ? "A live copy already exists"
                : reason === "protected"
                  ? "A protected file cannot be moved"
                  : "Cannot delete the currently active session",
            "warning",
          ),
        onDeleteRefused: (reason) =>
          ctx.ui.notify(
            reason === "current"
              ? "Cannot delete the currently active session"
              : "The current session is inside this session's tree",
            "warning",
          ),
        onReload: reload,
      });
      return picker;
    },
  );
}
