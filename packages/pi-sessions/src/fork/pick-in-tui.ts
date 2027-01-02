import { selectionKey } from "./picker-rows.ts";
import { usableObservation } from "./storage/file-snapshot.ts";
import { confirmSelection } from "./archive-entry.ts";
import {
  invalidateSummary,
  availableFileRecord,
  deferredChecks,
  planLiveFile,
  planFileRecord,
  verifyForOpen,
} from "./storage/file-interaction.ts";
import type { SessionArchiveBackend } from "./storage/backend.ts";
import {
  CompanionFailure,
  type InteractiveCheck,
} from "./storage/remote-companion-check.ts";
import {
  isRemoteSummaryReused,
  RemoteSummaryUseError,
} from "./storage/browse-summary-cache.ts";
import { matchesKey } from "@earendil-works/pi-tui";
import { batchCommand } from "./batch-archive/command.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { ArchiveFilter, Scope, SessionRecord } from "../types.ts";
import { displayTitle } from "../paths.ts";
import { loadSessions } from "../sessions.ts";
import { PickerState } from "../picker-state.ts";
import { MoveDialog, moveKey } from "./move/ui.ts";
import { runMove } from "./move/command.ts";
import type { Prepared } from "./move/artifacts.ts";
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
import { invalidateCatalog } from "./catalog-invalidation.ts";
import { deleteRemoteSession } from "./delete-with-mutation.ts";
import {
  assertDistinctSessionRoots,
  SessionCatalog,
  SessionRootsOverlapError,
} from "./session-catalog.ts";
import { FullTextStore, canFullText } from "./full-text.ts";
import { FullTextQueue, type FullTextQueueContext } from "./full-text-queue.ts";
import { subscribeMutations } from "./mutation-events.ts";
import { planSubtree, type SubtreePlan } from "./subtree-plan.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import type { MutationResult } from "./mutation-log.ts";
import { CROSS_DEVICE_HINT } from "./storage/config.ts";

function planRefusedMessage(
  reason: Extract<SubtreePlan, { kind: "refused" }>["reason"],
): string {
  if (reason === "cross-device") return CROSS_DEVICE_HINT;
  if (reason === "invalid-destination")
    return hostCapabilities().jsonl
      ? "Invalid session destination"
      : "Safe session discovery is unavailable on this host";
  if (reason === "live-exists") return "A live copy already exists";
  if (reason === "protected") return "A protected file cannot be moved";
  return "Cannot delete the currently active session";
}

/** The terminal picker; resolves to the chosen record, or null when cancelled. */
export async function pickInTui(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: SessionRecord[],
  filter: ArchiveFilter | undefined,
  backend?: SessionArchiveBackend,
): Promise<SessionRecord | null> {
  let batchAll: boolean | undefined;
  let confirmed: Prepared | undefined;
  const result = await ctx.ui.custom<SessionRecord | null>(
    (tui, theme, keybindings, done) => {
      const lifetime = new AbortController();
      type PickerCheck = InteractiveCheck & { current: () => boolean };
      const plans = new WeakMap<SessionRecord, PickerCheck>();
      const texts = new FullTextStore();
      let invalidateRemoteUse: (
        remote: NonNullable<SessionRecord["observation"]>,
      ) => void = () => {};
      const pendingPlanRemotes = new Set<
        NonNullable<SessionRecord["observation"]>
      >();
      const invalidateRemoteCache = (
        remote: NonNullable<SessionRecord["observation"]>,
      ): void => {
        invalidateSummary(remote);
        texts.forgetRemoteBody(remote);
      };
      const bindSnapshot = (record: SessionRecord) => {
        const generation = loadToken;
        return () =>
          !closed &&
          generation === loadToken &&
          record.observation !== undefined &&
          publishedRemotes.has(record.observation) &&
          catalog.projectCheck(record) === record;
      };
      const state = new PickerState(
        records,
        ctx.sessionManager.getSessionFile(),
        ctx.cwd,
        (record, kind) => {
          if (record.archiveRef && record.archiveBackend?.planSync)
            return record.archiveBackend.planSync(
              record.archiveRef,
              kind,
              ctx.sessionManager.getSessionFile(),
            );
          if (!publishedIdentityMatches(record))
            return { kind: "refused", reason: "invalid-destination" };
          const current = ctx.sessionManager.getSessionFile();
          return planSubtree(
            record.info.path,
            kind,
            current === undefined ? [] : [current],
            current,
            record.physicalIdentity,
            undefined,
            (record.archiveBackend ?? record.archiveTarget)?.descriptor,
          );
        },
        (record, kind) => {
          const current = ctx.sessionManager.getSessionFile();
          const target = record.archiveBackend ?? record.archiveTarget;
          if (
            target &&
            !target.planObserved &&
            !target.containsSession &&
            (record.archived || kind === "archive")
          )
            return confirmSelection(target, record, kind, current);
          const remote = record.observation;
          if (!remote) return planLiveFile(record, kind, current);
          if (record.actionable === false || !usableObservation(remote))
            return Promise.resolve({
              kind: "refused" as const,
              reason: "invalid-destination" as const,
            });
          const interactive: PickerCheck = {
            current: bindSnapshot(record),
            hasKnownFailure: (targets) => catalog.hasKnownFailure(targets),
          };
          plans.set(record, interactive);
          const invalidateIfChanged = (error: unknown): never => {
            // Companion failures are scoped by rejectCheck to the actual
            // target; only root summary comparison failures revoke the whole
            // selected reference and its cached body/pass state.
            if (!(error instanceof CompanionFailure)) {
              invalidateRemoteCache(remote);
              pendingPlanRemotes.add(remote);
            }
            throw error;
          };
          return (
            record.archiveBackend?.planObserved?.bind(record.archiveBackend) ??
            planFileRecord
          )(remote, kind, interactive, lifetime.signal, current).catch(
            invalidateIfChanged,
          );
        },
        (record) => texts.isProjectedVerified(record),
      );
      if (filter !== undefined) state.setArchiveFilter(filter);
      state.beginLoading();
      const catalog = new SessionCatalog({ interactive: true, backend });
      const remoteProgress = () =>
        state.loadingPhase === "archive" &&
        (backend
          ? backend.descriptor.capabilities.batchPreview === "deferred"
          : deferredChecks());
      let picker: SessionPicker | undefined;
      let publishedRecords = records;
      const publishedRemotes = new Set<
        NonNullable<SessionRecord["observation"]>
      >();
      const setPublishedRecords = (next: SessionRecord[]): void => {
        publishedRecords = next;
        publishedRemotes.clear();
        for (const row of next)
          if (row.observation !== undefined)
            publishedRemotes.add(row.observation);
      };
      setPublishedRecords(records);
      let catalogComplete = false;
      let textController: AbortController | undefined;
      let textToken = 0;
      let pendingTextProjection:
        | { token: number; controller: AbortController; epoch: number }
        | undefined;
      let textProjectionTimer: ReturnType<typeof setTimeout> | undefined;
      let currentRange = `${state.scope}:${state.archiveFilter}`;
      const project = (): void => {
        state.setRecords(
          texts.projectVerified(publishedRecords, state.fullText),
        );
      };
      const removePublishedRemote = (
        remote: NonNullable<SessionRecord["observation"]>,
      ): void => {
        if (
          !publishedRemotes.has(remote) &&
          !publishedRecords.some((row) => row.observation === remote)
        )
          return;
        setPublishedRecords(
          publishedRecords.filter((row) => row.observation !== remote),
        );
        project();
        tui.requestRender();
      };
      invalidateRemoteUse = (remote) => {
        invalidateRemoteCache(remote);
        removePublishedRemote(remote);
      };
      const flushPendingPlanRemotes = (): void => {
        if (pendingPlanRemotes.size === 0) return;
        const pending = [...pendingPlanRemotes];
        pendingPlanRemotes.clear();
        for (const remote of pending) removePublishedRemote(remote);
      };
      const rejectCheck = (error: CompanionFailure) => {
        if (closed || !error.definite) return;
        for (const remote of catalog.rejectCheck(error, publishedRecords))
          texts.forgetRemoteBody(remote);
        setPublishedRecords(
          publishedRecords.map((row) => catalog.projectCheck(row)),
        );
        if (state.fullText && textController && textQueue.isActive)
          textQueue.setRecords(publishedRecords, {
            complete: catalogComplete,
            signal: textController.signal,
          });
        project();
        tui.requestRender();
      };
      const failedBeforeWrite = (check?: PickerCheck) => {
        if (!check?.failure || check.writing) return false;
        if (check.current()) rejectCheck(check.failure);
        return true;
      };
      const scheduleTextProjection = (
        token: number,
        controller: AbortController,
        epoch: number,
      ): void => {
        if (
          closed ||
          token !== textToken ||
          controller.signal.aborted ||
          epoch !== texts.epoch
        )
          return;
        pendingTextProjection = { token, controller, epoch };
        if (textProjectionTimer !== undefined) return;
        textProjectionTimer = setTimeout(() => {
          textProjectionTimer = undefined;
          const pending = pendingTextProjection;
          pendingTextProjection = undefined;
          if (
            !pending ||
            closed ||
            pending.token !== textToken ||
            pending.controller.signal.aborted ||
            pending.epoch !== texts.epoch
          )
            return;
          project();
          tui.requestRender();
        }, 16);
      };
      const isRemoteRecordCurrent = (
        record: SessionRecord,
        context: FullTextQueueContext,
      ): boolean => {
        if (closed || !textController || textController.signal.aborted)
          return false;
        if (context.lifecycle !== textQueue.lifecycle) return false;
        if (context.round !== textQueue.round) return false;
        if (context.epoch !== undefined && context.epoch !== texts.epoch)
          return false;
        if (record.observation !== undefined)
          return publishedRemotes.has(record.observation);
        return true;
      };
      const stopText = (): void => {
        textToken++;
        if (textProjectionTimer !== undefined)
          clearTimeout(textProjectionTimer);
        textProjectionTimer = undefined;
        pendingTextProjection = undefined;
        textController?.abort();
        textController = undefined;
        textQueue.stop();
        texts.clear();
        state.clearSelectionAnchor();
        project();
        picker?.releaseRenderedRows();
      };
      const handleTextError = (
        record: SessionRecord,
        error: unknown,
        context: FullTextQueueContext,
      ): void => {
        if (closed || !textController || textController.signal.aborted) return;
        if (context.lifecycle !== textQueue.lifecycle) return;
        if (context.round !== textQueue.round) return;
        if (error instanceof RemoteSummaryUseError) {
          if (context.epoch !== undefined && context.epoch !== texts.epoch)
            return;
          if (record.observation) {
            const owns =
              publishedRemotes.has(record.observation) ||
              catalog.retains(record.observation);
            if (!owns) return;
            texts.forgetRemoteBody(record.observation);
          }
          ctx.ui.notify(
            `Full-text search failed: ${errorMessage(error)}`,
            "warning",
          );
          if (error.definite) {
            catalog.forgetRemote();
            if (record.observation) {
              setPublishedRecords(
                publishedRecords.filter(
                  (row) => row.observation !== record.observation,
                ),
              );
              project();
            }
            reload(state.scope);
          } else {
            project();
            tui.requestRender();
          }
          return;
        }
        if (error instanceof CompanionFailure) {
          if (context.epoch !== undefined && context.epoch !== texts.epoch)
            return;
          if (!record.observation) return;
          const current =
            !closed &&
            !textController.signal.aborted &&
            context.lifecycle === textQueue.lifecycle &&
            (context.epoch === undefined || context.epoch === texts.epoch) &&
            publishedRemotes.has(record.observation);
          if (!current && !catalog.retains(record.observation)) return;
          rejectCheck(error);
        }
        ctx.ui.notify(
          `Full-text search failed: ${errorMessage(error)}`,
          "warning",
        );
        if (error instanceof SessionRootsOverlapError) {
          if (state.fullText) state.toggleFullText();
          stopText();
          tui.requestRender();
        }
      };
      const textQueue = new FullTextQueue({
        verifyCached: (record, context) =>
          record.observation !== undefined &&
          isRemoteSummaryReused(record.observation)
            ? texts.verifyCachedRemote(record, context?.signal)
            : texts.verifyCached(record),
        scan: async (record, context) => {
          context.epoch = texts.epoch;
          return await texts.scan(record, {
            signal: context.signal,
            requestId: `picker-text-${textToken}`,
            round: context.round,
            ...(record.observation === undefined
              ? {}
              : {
                  acceptRemote: () => {
                    if (!isRemoteRecordCurrent(record, context)) {
                      context.omitted = true;
                      return false;
                    }
                    return (
                      !!record.observation &&
                      catalog.acceptCheck(record.observation)
                    );
                  },
                }),
          });
        },
        markVerified: (record, round, text) =>
          texts.markVerified(record, round, text),
        isCurrent: (record, context) => isRemoteRecordCurrent(record, context),
        onVerified: (_record, context) => {
          if (
            closed ||
            !textController ||
            textController.signal.aborted ||
            context.lifecycle !== textQueue.lifecycle
          )
            return;
          scheduleTextProjection(textToken, textController, texts.epoch);
        },
        onFailed: (record, context) => {
          if (
            !closed &&
            context.lifecycle === textQueue.lifecycle &&
            context.round === textQueue.round
          )
            state.noteVerificationFailure(record);
        },
        onError: (record, error, context) =>
          handleTextError(record, error, context),
        discardBody: (record) => texts.discardBody(record),
      });
      const activateTextQueue = (
        records: readonly SessionRecord[],
        complete: boolean,
      ): void => {
        if (!state.fullText || !textController) return;
        const round = texts.beginVerificationRound();
        textQueue.start(round, records, {
          complete,
          signal: textController.signal,
        });
      };
      const beginTextRound = (
        records: readonly SessionRecord[],
        complete: boolean,
      ): void => {
        if (!state.fullText || !textController) return;
        const round = texts.beginVerificationRound();
        textQueue.beginRound(round, records, {
          complete,
          signal: textController.signal,
        });
      };
      const syncTextQueue = (
        records: readonly SessionRecord[],
        complete: boolean,
      ): void => {
        if (!state.fullText || !textController || !textQueue.isActive) return;
        textQueue.setRecords(records, {
          complete,
          signal: textController.signal,
        });
      };
      const consumeMutation = (
        result: MutationResult,
        physical: readonly string[] = [],
      ): void => {
        if (
          state.fullText &&
          textController &&
          (result.performed || result.mutationUncertain)
        )
          state.captureSelectionAnchor();
        invalidateCatalog(catalog, result, physical);
        const previousEpoch = texts.epoch;
        texts.applyMutation(result);
        if (texts.epoch !== previousEpoch) project();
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
        if (closed) return;
        flushPendingPlanRemotes();
        const range = `${scope}:${state.archiveFilter}`;
        if (range !== currentRange) {
          currentRange = range;
          stopText();
          setPublishedRecords([]);
          project();
          if (state.fullText) {
            textController = new AbortController();
            activateTextQueue([], false);
          }
        } else if (state.fullText && textController) {
          // Capture before removing body projections and clearing records.
          state.captureSelectionAnchor();
          beginTextRound(publishedRecords, catalogComplete);
        }
        const token = ++loadToken;
        catalogComplete = false;
        loadController?.abort();
        const controller = new AbortController();
        loadController = controller;
        state.beginLoading();
        // A same-range reload must keep the just-updated snapshot visible.
        state.setRecords(
          texts.projectVerified(publishedRecords, state.fullText),
        );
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
            setPublishedRecords(next);
            syncTextQueue(next, false);
            project();
            state.setLoadingProgress(
              progress.loaded,
              progress.total,
              progress.phase,
            );
            // Progress is per slug, so even a locally complete batch can be
            // intermediate for the overall multi-slug request.
            const frame =
              next.length || remoteProgress()
                ? waitForFrame(controller.signal)
                : undefined;
            tui.requestRender();
            if (frame) await frame;
          },
        })
          .then((next) => {
            if (token !== loadToken || state.scope !== scope) return;
            setPublishedRecords(next);
            catalogComplete = true;
            texts.prune(next);
            syncTextQueue(next, true);
            state.finishLoading(texts.projectVerified(next, state.fullText));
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
        lifetime.abort();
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

      let dialog: MoveDialog | undefined;
      picker = new SessionPicker({
        scanningRemote: () => remoteProgress() && !state.loadingTotal,
        remoteLabel: (row) =>
          row.observation && catalog.needsCheck(row.observation)
            ? `[companions unchecked] ${displayTitle(row.info)}`
            : undefined,
        moveDialog: () => dialog,
        onMove(data) {
          if (matchesKey(data, "ctrl+b")) {
            if (
              !catalogComplete ||
              state.loading ||
              state.archiveFilter !== "active" ||
              state.query ||
              state.namedOnly
            ) {
              ctx.ui.notify(
                "Wait for loading and use active sessions without search or named-only filters",
                "warning",
              );
            } else {
              batchAll = state.scope === "all";
              finish(null);
            }
            return true;
          }
          if (!moveKey(data)) return false;
          const row = state.selectedRow();
          if (state.loading) ctx.ui.notify("请等待列表加载完成", "warning");
          else if (row) {
            try {
              dialog = new MoveDialog(ctx, row.record, (plan) => {
                dialog = undefined;
                if (plan) {
                  confirmed = plan;
                  finish(null);
                }
              });
            } catch (error) {
              ctx.ui.notify(errorMessage(error), "warning");
            }
          }
          return true;
        },
        state,
        theme,
        tui,
        keybindings,
        canAct: (record) => {
          if (record.archiveBackend && !record.observation) {
            const valid =
              record.actionable !== false &&
              !!record.archiveRef &&
              (record.archiveBackend.canActSync?.(record.archiveRef) ?? true);
            if (!valid) ctx.ui.notify("Invalid session destination", "warning");
            return valid;
          }
          if (record.observation !== undefined) {
            const valid =
              record.actionable !== false &&
              usableObservation(record.observation);
            if (!valid)
              ctx.ui.notify(
                record.observation.error ?? "Invalid session destination",
                "warning",
              );
            return valid;
          }
          const valid =
            publishedIdentityMatches(record) && availableFileRecord(record);
          if (!valid) ctx.ui.notify("Invalid session destination", "warning");
          return valid;
        },
        canRename: (record) =>
          record.archiveBackend?.descriptor.capabilities.rename ??
          !record.observation,
        onRenameRefused: () =>
          ctx.ui.notify(
            "Restore this remote session before renaming",
            "warning",
          ),
        onRender: () => {
          for (const wake of frameWaiters) wake();
          if (!mounted) {
            mounted = true;
            queueMicrotask(() => {
              if (!closed) reload(state.scope);
            });
          }
        },
        onResume: async (record) => {
          const remote = record.observation;
          if (!remote) return finish(record);
          if (
            !usableObservation(remote) ||
            !record.actionable ||
            catalog.projectCheck(record) !== record
          ) {
            ctx.ui.notify(
              remote.error ?? "Invalid session destination",
              "warning",
            );
            return;
          }
          const current = bindSnapshot(record);
          try {
            await (record.archiveBackend?.verifyOpen?.(
              remote,
              lifetime.signal,
            ) ?? verifyForOpen(remote, lifetime.signal));
            if (current() && catalog.acceptCheck(remote)) finish(record);
          } catch (error) {
            if (!current()) return;
            if (error instanceof CompanionFailure) rejectCheck(error);
            else if (isRemoteSummaryReused(remote)) {
              texts.forgetRemoteBody(remote);
              if (error instanceof RemoteSummaryUseError && error.definite) {
                catalog.forgetRemote();
                reload(state.scope);
              } else {
                project();
                tui.requestRender();
              }
            }
            ctx.ui.notify(errorMessage(error), "warning");
          }
        },
        onCancel: () => finish(null),
        waitForAction: (record) => {
          return (
            !!(
              (record.archiveBackend &&
                !record.observation &&
                !record.archiveBackend.planSync) ||
              (record.archiveTarget &&
                !record.archiveTarget.descriptor.capabilities.nativeMove) ||
              record.observation
            ) || deferredChecks()
          );
        },
        onActionError: (error) =>
          ctx.ui.notify(
            `Session operation failed: ${errorMessage(error)}`,
            "error",
          ),
        onTextModeChange: (enabled) => {
          if (!enabled) {
            stopText();
            return;
          }
          try {
            if (!backend) assertDistinctSessionRoots();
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
          activateTextQueue(publishedRecords, catalogComplete);
          project();
          tui.requestRender();
        },
        onQueryChange: () => {
          // Query changes only update view matching; verified bodies stay warm.
        },
        onToggleArchive: (record) => {
          const check = plans.get(record);
          if (record.observation && !check?.current()) return;
          const physical = capturedPaths(record);
          let changed = false;
          return toggleArchive(
            pi,
            ctx,
            record,
            (result) => {
              changed = result.performed || result.mutationUncertain;
              if (!check?.failure || check.writing)
                consumeMutation(result, physical);
            },
            check,
          )
            .then(() => {
              if (failedBeforeWrite(check)) return;
              if (record.observation) {
                invalidateRemoteUse(record.observation);
                catalog.forgetRemote();
              }
              if (changed || record.observation) reload(state.scope);
            })
            .catch((error) => {
              ctx.ui.notify(
                `Failed to archive session: ${errorMessage(error)}`,
                "error",
              );
              if (record.observation) {
                invalidateRemoteUse(record.observation);
                catalog.forgetRemote();
                reload(state.scope);
              }
            });
        },
        onRename: (record, name) => {
          const physical = capturedPaths(record);
          let changed = false;
          const renamed = renameSession(pi, ctx, record, name, (result) => {
            changed = result.performed || result.mutationUncertain;
            consumeMutation(result, physical);
          });
          if (renamed instanceof Promise) {
            void renamed.then((ok) => {
              if (ok) reload(state.scope);
            });
            return;
          }
          if (renamed) {
            setPublishedRecords(
              publishedRecords.map((item) =>
                selectionKey(item) === selectionKey(record)
                  ? { ...item, info: { ...item.info, name: name.trim() } }
                  : item,
              ),
            );
            syncTextQueue(publishedRecords, catalogComplete);
            project();
            tui.requestRender();
          }
          if (changed) reload(state.scope);
        },
        onDelete: (record) => {
          if (
            record.archiveBackend &&
            !record.archiveBackend.deleteSync &&
            !record.archiveBackend.deleteMounted
          )
            return Promise.resolve(deleteSession(ctx, record))
              .then(() => reload(state.scope))
              .catch((error) => {
                ctx.ui.notify(errorMessage(error), "error");
                reload(state.scope);
              });
          const physical = capturedPaths(record);
          const remote = record.observation;
          if (remote !== undefined) {
            const check = plans.get(record);
            if (!check?.current()) return;
            return deleteRemoteSession(
              ctx,
              record,
              (result) => {
                if (!check?.failure || check.writing)
                  consumeMutation(result, physical);
              },
              check,
            )
              .then(() => {
                if (failedBeforeWrite(check)) return;
                invalidateRemoteUse(remote);
                catalog.forgetRemote();
                reload(state.scope);
              })
              .catch((error) => {
                invalidateRemoteUse(remote);
                catalog.forgetRemote();
                ctx.ui.notify(
                  `Failed to delete remote session: ${errorMessage(error)}`,
                  "error",
                );
                reload(state.scope);
              });
          }
          let changed = false;
          const outcome = deleteSession(ctx, record, (result) => {
            changed = result.performed || result.mutationUncertain;
            consumeMutation(result, physical);
          });
          const refresh = () => {
            if (changed) reload(state.scope);
          };
          if (outcome instanceof Promise) return outcome.then(refresh);
          refresh();
        },
        onLoadingAction: () =>
          ctx.ui.notify(
            "Please wait for sessions to finish loading",
            "warning",
          ),
        onPlanRefused: (reason) =>
          ctx.ui.notify(planRefusedMessage(reason), "warning"),
        planCurrent: (record) =>
          !record.observation || plans.get(record)?.current() === true,
        onPlanError: (error) => {
          if (error instanceof CompanionFailure) {
            pendingPlanRemotes.clear();
            rejectCheck(error);
            ctx.ui.notify(error.message, "warning");
            return;
          }
          flushPendingPlanRemotes();
          catalog.forgetRemote();
          ctx.ui.notify(
            `Failed to check session operation: ${errorMessage(error)}`,
            "error",
          );
          reload(state.scope);
        },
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
  if (batchAll !== undefined) {
    const value = await ctx.ui.input(
      "Archive before (YYYY-MM-DD, 24h, 30d, 2w)",
    );
    if (value !== undefined)
      await batchCommand(
        ctx,
        value,
        batchAll,
        backend ? () => backend : undefined,
      );
  }
  if (confirmed) await runMove(ctx, confirmed);
  return result;
}
