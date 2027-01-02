import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { basename, dirname } from "node:path";
import type {
  ExtensionCommandContext,
  KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  BatchCancelledError,
  startBatchRunner,
  type BatchRunner,
} from "./runner.ts";
import type {
  BatchAction,
  BatchExecuteSummary,
  BatchPhase,
  BatchPreviewSummary,
  BatchProgressEvent,
  BatchProgressListener,
  BatchProgressUnit,
  BatchRequestData,
  HostSnapshotProvider,
} from "./protocol.ts";

export const PROGRESS_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
] as const;
const ACTION_LABELS: Record<BatchAction, string> = {
  scan: "Scanning",
  verify: "Verifying",
  "remote-parents": "Checking remote parents",
  preflight: "Checking remote target",
  "target-check": "Checking target",
  upload: "Uploading",
  "local-archive": "Archiving locally",
  "tree-complete": "Tree complete",
};
const UNIT_LABELS: Record<BatchProgressUnit, [string, string]> = {
  directory: ["directory", "directories"],
  file: ["file", "files"],
  tree: ["tree", "trees"],
};
const STOPPING_LABEL = "Stopping: no new trees will start";

function previewVerifyScope(event: BatchProgressEvent): string | undefined {
  if (event.phase !== "preview" || event.action !== "verify" || !event.path)
    return undefined;
  const name = basename(event.path);
  const scope = name.endsWith(".jsonl") ? basename(dirname(event.path)) : name;
  return scope && scope !== "." && scope !== "/" ? scope : undefined;
}

function formatProgressAction(event: BatchProgressEvent): string {
  const label = ACTION_LABELS[event.action] ?? event.action;
  const scope = previewVerifyScope(event);
  return scope ? `${label} ${scope}` : label;
}

export function formatProgressCount(
  event: Pick<BatchProgressEvent, "unit" | "completed" | "total">,
): string {
  const [single, plural] = UNIT_LABELS[event.unit];
  if (event.total !== undefined)
    return `${event.completed}/${event.total} ${plural}`;
  const unit = event.completed === 1 ? single : plural;
  return `${event.completed} ${unit}`;
}

export function formatProgressStatus(event: BatchProgressEvent): string {
  const parts = [
    `${formatProgressAction(event)}: ${formatProgressCount(event)}`,
  ];
  if (
    event.unit === "tree" &&
    event.treeIndex !== undefined &&
    event.treeTotal !== undefined
  )
    parts.push(`tree ${event.treeIndex}/${event.treeTotal}`);
  return parts.join(" · ");
}

export type PanelOutcome<T> =
  | { kind: "done"; result: T }
  | { kind: "cancelled" }
  | { kind: "error"; error: unknown };

export interface BatchProgressPanelOptions<T> {
  phase: BatchPhase;
  tui: Pick<TUI, "requestRender">;
  keybindings?: Pick<KeybindingsManager, "matches">;
  done: (outcome: PanelOutcome<T>) => void;
  start: (progress: BatchProgressListener) => Promise<T>;
  onStop: () => void;
  now?: () => number;
}

/** In-place progress component with animation, elapsed seconds and Esc stop. */
export class BatchProgressPanel<T> implements Component {
  private display?: BatchProgressEvent;
  private pending?: BatchProgressEvent;
  private frame = 0;
  private readonly startedAt: number;
  private readonly now: () => number;
  private tickTimer?: ReturnType<typeof setInterval>;
  private startTimer?: ReturnType<typeof setTimeout>;
  private firstRenderDone = false;
  private workStarted = false;
  private stopping = false;
  private terminal = false;

  constructor(private readonly options: BatchProgressPanelOptions<T>) {
    this.now = options.now ?? (() => performance.now());
    this.startedAt = this.now();
  }

  private armTimers(): void {
    if (this.terminal || this.tickTimer !== undefined) return;
    this.tickTimer = setInterval(() => this.tick(), 100);
    this.startTimer = setTimeout(() => this.beginWork(), 0);
  }

  private beginWork(): void {
    if (this.terminal || this.workStarted) return;
    this.workStarted = true;
    if (this.startTimer !== undefined) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
    let work: Promise<T>;
    try {
      work = this.options.start((event) => this.onProgress(event));
    } catch (error) {
      this.finish({ kind: "error", error });
      return;
    }
    work.then(
      (result) => {
        if (this.terminal) return;
        if (this.stopping && this.options.phase === "preview") {
          this.finish({ kind: "cancelled" });
          return;
        }
        this.finish({ kind: "done", result });
      },
      (error) => {
        if (this.terminal) return;
        if (
          error instanceof BatchCancelledError ||
          (this.stopping && this.options.phase === "preview")
        ) {
          this.finish({ kind: "cancelled" });
          return;
        }
        this.finish({ kind: "error", error });
      },
    );
  }

  private onProgress(event: BatchProgressEvent): void {
    if (this.terminal) return;
    const previous = this.display;
    const changed =
      previous === undefined ||
      previous.phase !== event.phase ||
      previous.action !== event.action ||
      previous.unit !== event.unit ||
      (event.total !== undefined && event.completed >= event.total);
    if (changed) {
      this.display = event;
      this.pending = undefined;
      this.options.tui.requestRender();
    } else {
      this.pending = event;
    }
  }

  private tick(): void {
    if (this.terminal) return;
    this.frame = (this.frame + 1) % PROGRESS_FRAMES.length;
    if (this.pending) {
      this.display = this.pending;
      this.pending = undefined;
    }
    this.options.tui.requestRender();
  }

  private requestStop(): void {
    if (this.terminal || this.stopping) return;
    this.stopping = true;
    this.options.tui.requestRender();
    this.options.onStop();
    if (!this.workStarted) {
      if (this.options.phase === "preview") this.finish({ kind: "cancelled" });
      else if (this.firstRenderDone) this.beginWork();
    }
  }

  private finish(outcome: PanelOutcome<T>): void {
    if (this.terminal) return;
    this.terminal = true;
    this.clearTimers();
    this.options.done(outcome);
  }

  private clearTimers(): void {
    if (this.tickTimer !== undefined) clearInterval(this.tickTimer);
    if (this.startTimer !== undefined) clearTimeout(this.startTimer);
    this.tickTimer = undefined;
    this.startTimer = undefined;
  }

  invalidate(): void {
    /* Rendering reads live state directly. */
  }

  handleInput(data: string): void {
    if (this.terminal) return;
    if (
      data === "\x1b" ||
      this.options.keybindings?.matches(data, "tui.select.cancel")
    )
      this.requestStop();
  }

  render(width: number): string[] {
    const spinner = PROGRESS_FRAMES[this.frame % PROGRESS_FRAMES.length];
    const elapsed = Math.max(
      0,
      Math.floor((this.now() - this.startedAt) / 1000),
    );
    const display = this.display;
    let label: string;
    if (display) label = formatProgressAction(display);
    else
      label =
        this.options.phase === "preview"
          ? "Preparing batch"
          : "Starting archive";
    const seconds = `${elapsed}s`;
    const metrics = display
      ? [
          formatProgressCount(display),
          ...(display.unit === "tree" &&
          display.treeIndex !== undefined &&
          display.treeTotal !== undefined
            ? [`tree ${display.treeIndex}/${display.treeTotal}`]
            : []),
        ].join(" · ")
      : "";
    const single = `${spinner} ${label}${metrics ? ` · ${metrics}` : ""} · ${seconds}`;
    let lines: string[];
    if (visibleWidth(single) <= width) {
      lines = [single];
    } else {
      const actionLine = `${spinner} ${label}`;
      if (metrics) {
        const metricsWithSeconds = `${metrics} · ${seconds}`;
        lines =
          visibleWidth(metricsWithSeconds) <= width
            ? [actionLine, metricsWithSeconds]
            : [actionLine, metrics, seconds];
      } else {
        lines = [actionLine, seconds];
      }
    }
    if (this.stopping) lines.push(STOPPING_LABEL);
    const fitted = lines.map((line) => truncateToWidth(line, width));
    if (!this.firstRenderDone) {
      this.firstRenderDone = true;
      this.armTimers();
    }
    return fitted;
  }

  dispose(): void {
    const wasTerminal = this.terminal;
    this.terminal = true;
    this.clearTimers();
    if (!wasTerminal && !this.stopping) {
      this.stopping = true;
      this.options.onStop();
    }
  }
}

export interface StatusReporter {
  update(text: string): void;
  clear(): void;
}
export function createStatusReporter(
  ctx: Pick<ExtensionCommandContext, "ui">,
): StatusReporter {
  const key = "pi-sessions-batch";
  const canStatus = typeof ctx.ui.setStatus === "function";
  let last: string | undefined;
  return {
    update(text) {
      if (text === last) return;
      last = text;
      if (canStatus) ctx.ui.setStatus(key, text);
      else if (typeof ctx.ui.notify === "function") ctx.ui.notify(text, "info");
    },
    clear() {
      last = undefined;
      if (canStatus) ctx.ui.setStatus(key, undefined);
    },
  };
}

import type { ArchiveFactory } from "../storage/factory.ts";
import { preview, previewSummary, releaseBatchIndex } from "./plan.ts";
import { execute } from "./execute.ts";

type Runner = Pick<
  BatchRunner,
  "preview" | "execute" | "stop" | "close" | "closed"
>;
/** Explicit in-package factories cannot cross MessagePort. Use the same handlers and permit boundary. */
function injectedRunner(
  factory: ArchiveFactory,
  request: BatchRequestData,
  host: HostSnapshotProvider,
  progress: BatchProgressListener,
): Runner {
  let batch: Awaited<ReturnType<typeof preview>> | undefined;
  let stopped = false;
  return {
    async preview() {
      batch = await preview(
        { ...request, current: () => host.snapshot("current").current },
        { factory, host, progress },
      );
      if (stopped) throw new BatchCancelledError();
      return previewSummary(batch);
    },
    async execute() {
      if (!batch) throw new Error("Batch preview has not completed");
      const approved = batch;
      batch = undefined;
      const result = await execute(approved, {
        factory,
        host,
        progress,
        permits: {
          async acquire() {
            return stopped
              ? { allowed: false, reason: "stopped" }
              : { allowed: true };
          },
        },
      });
      return { ...result, reasons: [...result.reasons] };
    },
    stop() {
      stopped = true;
    },
    async close() {
      if (batch) releaseBatchIndex(batch.index);
      batch = undefined;
    },
    closed: Promise.resolve(),
  };
}
export interface BatchUiControllerOptions {
  factory?: ArchiveFactory;
  ctx: ExtensionCommandContext;
  request: BatchRequestData;
  host: HostSnapshotProvider;
}

/** Coordinates preview/execute panels, Esc stop and the RPC/status fallback. */
export class BatchUiController {
  private readonly ctx: ExtensionCommandContext;
  private readonly request: BatchRequestData;
  private readonly host: HostSnapshotProvider;
  private runner?: Runner;
  private readonly factory?: ArchiveFactory;
  private headless = false;
  private activeProgress?: BatchProgressListener;
  private status?: StatusReporter;
  private statusKey?: string;
  private closed = false;

  constructor(options: BatchUiControllerOptions) {
    this.factory = options.factory;
    this.ctx = options.ctx;
    this.request = options.request;
    this.host = options.host;
  }

  private emitProgress = (event: BatchProgressEvent): void => {
    this.activeProgress?.(event);
  };

  private ensureRunner(): Runner {
    if (!this.runner) {
      this.runner = this.factory
        ? injectedRunner(
            this.factory,
            this.request,
            this.host,
            this.emitProgress,
          )
        : startBatchRunner({
            request: this.request,
            host: this.host,
            progress: this.emitProgress,
          });
    }
    return this.runner;
  }

  private requestStop(): void {
    this.runner?.stop();
  }

  private ensureStatus(): StatusReporter {
    if (!this.status) this.status = createStatusReporter(this.ctx);
    return this.status;
  }

  private updateHeadlessStatus(event: BatchProgressEvent): void {
    const key = `${event.phase}:${event.action}:${event.unit}`;
    const finalValue =
      event.total !== undefined && event.completed >= event.total;
    if (key === this.statusKey && !finalValue) return;
    this.statusKey = key;
    this.ensureStatus().update(formatProgressStatus(event));
  }

  private async runHeadlessPreview(): Promise<BatchPreviewSummary> {
    const status = this.ensureStatus();
    status.update("Preparing batch...");
    this.activeProgress = (event) => this.updateHeadlessStatus(event);
    try {
      const runner = this.ensureRunner();
      const summary = await runner.preview();
      if (summary.treeCount > 0) status.update("Awaiting confirmation...");
      return summary;
    } catch (error) {
      await this.runner?.close();
      throw error;
    } finally {
      this.activeProgress = undefined;
    }
  }

  private async runHeadlessExecute(): Promise<BatchExecuteSummary> {
    const status = this.ensureStatus();
    status.update("Starting archive...");
    this.activeProgress = (event) => this.updateHeadlessStatus(event);
    try {
      const runner = this.ensureRunner();
      return await runner.execute();
    } finally {
      this.activeProgress = undefined;
      status.clear();
    }
  }

  async preview(): Promise<BatchPreviewSummary | undefined> {
    if (typeof this.ctx.ui.custom !== "function") {
      this.headless = true;
      return this.runHeadlessPreview();
    }
    let panelStarted = false;
    const outcome = await this.ctx.ui.custom<PanelOutcome<BatchPreviewSummary>>(
      (tui, _theme, keybindings, done) => {
        panelStarted = true;
        return new BatchProgressPanel<BatchPreviewSummary>({
          phase: "preview",
          tui,
          keybindings,
          done,
          start: (progress) => {
            this.activeProgress = progress;
            const runner = this.ensureRunner();
            return runner.preview().finally(() => {
              if (this.activeProgress === progress)
                this.activeProgress = undefined;
            });
          },
          onStop: () => this.requestStop(),
        });
      },
    );
    if (!panelStarted) {
      this.headless = true;
      return this.runHeadlessPreview();
    }
    if (!outcome || outcome.kind === "cancelled") return undefined;
    if (outcome.kind === "error") throw outcome.error;
    return outcome.result;
  }

  async execute(): Promise<BatchExecuteSummary | undefined> {
    if (!this.runner) throw new Error("Batch preview has not completed");
    if (this.headless || typeof this.ctx.ui.custom !== "function")
      return this.runHeadlessExecute();
    let panelStarted = false;
    const outcome = await this.ctx.ui.custom<PanelOutcome<BatchExecuteSummary>>(
      (tui, _theme, keybindings, done) => {
        panelStarted = true;
        return new BatchProgressPanel<BatchExecuteSummary>({
          phase: "execute",
          tui,
          keybindings,
          done,
          start: (progress) => {
            this.activeProgress = progress;
            return this.runner!.execute().finally(() => {
              if (this.activeProgress === progress)
                this.activeProgress = undefined;
            });
          },
          onStop: () => this.requestStop(),
        });
      },
    );
    if (!panelStarted) return this.runHeadlessExecute();
    if (!outcome || outcome.kind === "cancelled") return undefined;
    if (outcome.kind === "error") throw outcome.error;
    return outcome.result;
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.runner?.closed;
      return;
    }
    this.closed = true;
    this.status?.clear();
    this.activeProgress = undefined;
    await this.runner?.close();
  }
}
