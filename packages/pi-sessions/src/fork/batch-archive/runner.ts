import { MessageChannel, Worker } from "node:worker_threads";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { forgetAfterMutation } from "../archive-with-mutation.ts";
import { publishMutation } from "../mutation-events.ts";
import {
  clearProcessBrowseSummaryCache,
  invalidateRemoteBrowseAfterMutation,
} from "../storage/browse-summary-cache.ts";
import type { MutationResult } from "../mutation-log.ts";
import {
  sameBatchTarget,
  type BatchExecuteSummary,
  type BatchPreviewSummary,
  type BatchProgressListener,
  type BatchRequestData,
  type BatchTargetSnapshot,
  type HostSnapshotRequestMessage,
  type HostSnapshotResponseMessage,
  type HostSnapshotProvider,
  type MainToWorkerMessage,
  type TreeOutcome,
  type TreePermitDecision,
  type TreePermitRequest,
  type WorkerToMainMessage,
} from "./protocol.ts";

export class BatchCancelledError extends Error {
  constructor() {
    super("Batch cancelled");
    this.name = "BatchCancelledError";
  }
}
export interface BatchRunnerOptions {
  request: BatchRequestData;
  host: HostSnapshotProvider;
  progress?: BatchProgressListener;
  /** Bounded wait for a host snapshot response; defaults to 5000ms. */
  snapshotTimeoutMs?: number;
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
type Phase =
  | "idle"
  | "previewing"
  | "await-auth"
  | "executing"
  | "done"
  | "cancelled";

export class BatchRunner {
  readonly threadId: number;
  readonly closed: Promise<void>;
  private readonly request: BatchRequestData;
  private readonly host: HostSnapshotProvider;
  private readonly progress?: BatchProgressListener;
  private readonly worker: Worker;
  private readonly snapshotChannel: MessageChannel;
  private readonly resolveClosed: () => void;
  private phase: Phase = "idle";
  private stopRequested = false;
  private cancelled = false;
  private previewSummary?: BatchPreviewSummary;
  private previewResolve?: (summary: BatchPreviewSummary) => void;
  private previewReject?: (error: Error) => void;
  private executeResolve?: (result: BatchExecuteSummary) => void;
  private executeReject?: (error: Error) => void;
  private finalResult?: BatchExecuteSummary;
  private fatalError?: Error;
  private exitCode?: number;
  private exited = false;
  private outcomes: TreeOutcome[] = [];
  private inFlight?: TreePermitRequest;
  private transportClosed = false;

  constructor(options: BatchRunnerOptions) {
    this.request = options.request;
    this.host = options.host;
    this.progress = options.progress;
    this.snapshotChannel = new MessageChannel();
    let resolveClosed!: () => void;
    this.closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    this.resolveClosed = resolveClosed;
    this.worker = new Worker(new URL("./worker.mjs", import.meta.url), {
      env: process.env,
      execArgv: ["--disable-warning=ExperimentalWarning"],
      workerData: {
        agentDir: getAgentDir(),
        snapshotPort: this.snapshotChannel.port2,
        snapshotTimeoutMs: options.snapshotTimeoutMs ?? 5000,
      },
      transferList: [this.snapshotChannel.port2],
    });
    this.threadId = this.worker.threadId;
    this.worker.on("message", (message: WorkerToMainMessage) =>
      this.handleMessage(message),
    );
    this.worker.on("error", (error) => {
      this.fatalError = error instanceof Error ? error : new Error(String(error));
    });
    this.worker.on("exit", (code) => this.handleExit(code));
    this.snapshotChannel.port1.on(
      "message",
      (message: HostSnapshotRequestMessage) =>
        this.handleSnapshotRequest(message),
    );
  }

  preview(): Promise<BatchPreviewSummary> {
    if (this.phase !== "idle")
      return Promise.reject(new Error("Batch preview already started"));
    this.phase = "previewing";
    return new Promise<BatchPreviewSummary>((resolve, reject) => {
      this.previewResolve = resolve;
      this.previewReject = reject;
      if (this.exited) {
        this.rejectPreview(
          this.fatalError ??
            new Error(
              `Batch worker exited before preview (code ${this.exitCode ?? "unknown"})`,
            ),
        );
        return;
      }
      try {
        this.worker.postMessage({
          type: "preview",
          request: this.request,
        } satisfies MainToWorkerMessage);
      } catch (error) {
        this.rejectPreview(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  execute(): Promise<BatchExecuteSummary> {
    if (this.exited)
      return Promise.reject(
        this.fatalError ?? new Error("Batch worker is no longer running"),
      );
    if (this.phase !== "await-auth" || !this.previewSummary)
      return Promise.reject(new Error("Batch preview is not awaiting authorization"));
    if (this.stopRequested || this.cancelled) {
      const summary = this.previewSummary;
      const result: BatchExecuteSummary = {
        completed: 0,
        skipped: summary.skipped.length,
        reasons: [...summary.skipped],
        failed: 0,
        remaining: summary.trees.length,
        error: "",
      };
      this.phase = "done";
      this.closeTransport(true);
      return this.closed.then(() => result);
    }
    this.phase = "executing";
    return new Promise<BatchExecuteSummary>((resolve, reject) => {
      this.executeResolve = resolve;
      this.executeReject = reject;
      try {
        this.worker.postMessage({
          type: "authorize",
        } satisfies MainToWorkerMessage);
      } catch (error) {
        this.rejectExecute(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  /** Request a phase-aware stop: preview cancels; execution stops new trees. */
  stop(): void {
    if (this.phase === "done" || this.phase === "cancelled") return;
    this.stopRequested = true;
    if (this.phase === "idle" || this.phase === "previewing") {
      this.cancelled = true;
      this.phase = "cancelled";
      this.closeTransport(true);
    }
    // During authorization/execution the in-flight tree is allowed to finish;
    // execute() returns all-remaining before start, and later permit requests
    // are denied by the main thread.
  }

  /** Release the worker: cancels preview/idle workers, stops safely in execute. */
  close(): Promise<void> {
    if (this.phase === "executing") {
      this.stop();
      return this.closed;
    }
    if (this.phase !== "done" && this.phase !== "cancelled") {
      this.cancelled = true;
      this.phase = "cancelled";
      this.closeTransport(true);
    }
    return this.closed;
  }

  private rejectPreview(error: Error): void {
    const reject = this.previewReject;
    this.previewResolve = undefined;
    this.previewReject = undefined;
    reject?.(error);
  }
  private rejectExecute(error: Error): void {
    const reject = this.executeReject;
    this.executeResolve = undefined;
    this.executeReject = undefined;
    reject?.(error);
  }

  private handleSnapshotRequest(message: HostSnapshotRequestMessage): void {
    if (!message || message.type !== "snapshot-request") return;
    void (async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.transportClosed) return;
      let response: HostSnapshotResponseMessage;
      try {
        const snapshot = this.host.snapshot(message.checkpoint);
        response = {
          type: "snapshot-response",
          id: message.id,
          snapshot,
        };
      } catch (error) {
        response = {
          type: "snapshot-response",
          id: message.id,
          error: errorMessage(error),
        };
      }
      if (this.transportClosed) return;
      try {
        this.snapshotChannel.port1.postMessage(response);
      } catch {
        return;
      }
      const signal = new Int32Array(message.signal);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
    })();
  }

  private handleMutation(result: MutationResult): void {
    invalidateRemoteBrowseAfterMutation(result);
    forgetAfterMutation(result);
    publishMutation(result);
  }

  private handlePermitRequest(request: TreePermitRequest): void {
    const reply = (decision: TreePermitDecision): void => {
      if (this.exited) return;
      try {
        this.worker.postMessage({
          type: "permit",
          treeIndex: request.treeIndex,
          decision,
        } satisfies MainToWorkerMessage);
      } catch {
        /* The exit path reports the worker failure. */
      }
    };
    if (this.stopRequested) {
      reply({ allowed: false, reason: "stopped" });
      return;
    }
    if (!this.previewSummary) {
      this.stopRequested = true;
      reply({ allowed: false, reason: "Batch preview unavailable" });
      return;
    }
    try {
      const snapshot = this.host.snapshot("target");
      const approved: BatchTargetSnapshot = {
        archiveConfig: this.previewSummary.archiveConfig,
        location: this.previewSummary.location,
        resolvedPath: this.previewSummary.target,
      };
      if (!sameBatchTarget(snapshot, approved)) {
        this.stopRequested = true;
        reply({ allowed: false, reason: "Archive target changed" });
        return;
      }
    } catch (error) {
      this.stopRequested = true;
      reply({ allowed: false, reason: errorMessage(error) });
      return;
    }
    this.inFlight = request;
    reply({ allowed: true });
  }

  private handleMessage(message: WorkerToMainMessage): void {
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "progress":
        if (this.progress) {
          try {
            this.progress(message.event);
          } catch {
            /* Progress observers cannot block the batch. */
          }
        }
        break;
      case "preview-result":
        if (this.cancelled || this.phase !== "previewing") return;
        this.previewSummary = message.summary;
        this.phase = "await-auth";
        {
          const resolve = this.previewResolve;
          this.previewResolve = undefined;
          this.previewReject = undefined;
          resolve?.(message.summary);
        }
        break;
      case "permit-request":
        this.handlePermitRequest(message.request);
        break;
      case "tree-result":
        this.outcomes.push(message.outcome);
        if (
          this.inFlight &&
          this.inFlight.treeIndex === message.outcome.treeIndex
        )
          this.inFlight = undefined;
        break;
      case "mutation":
        this.handleMutation(message.result);
        break;
      case "execute-result":
        this.finalResult = message.result;
        this.phase = "done";
        this.closeTransport(true);
        break;
      case "error":
        this.fatalError = new Error(message.message);
        this.closeTransport(true);
        break;
    }
  }

  private abnormalResult(error: Error): BatchExecuteSummary {
    const summary = this.previewSummary;
    const completed = this.outcomes.filter(
      (outcome) => outcome.kind === "completed",
    ).length;
    const skippedOutcomes = this.outcomes.filter(
      (outcome): outcome is Extract<TreeOutcome, { kind: "skipped" }> =>
        outcome.kind === "skipped",
    );
    const failedOutcomes = this.outcomes.filter(
      (outcome) => outcome.kind === "failed",
    ).length;
    const inFlightFailed = this.inFlight ? 1 : 0;
    const started = this.outcomes.length + inFlightFailed;
    const treeTotal = summary?.trees.length ?? 0;
    const remaining = Math.max(0, treeTotal - started);
    const skippedPreview = summary?.skipped.length ?? 0;
    const reasons = [
      ...(summary?.skipped ?? []),
      ...skippedOutcomes.map((outcome) => outcome.reason),
    ];
    const inFlightNote = this.inFlight
      ? ` Worker exited while ${this.inFlight.root} was in flight; that tree's result is uncertain.`
      : "";
    const remainingNote = remaining
      ? ` ${remaining} later tree(s) not attempted.`
      : "";
    return {
      completed,
      skipped: skippedPreview + skippedOutcomes.length,
      failed: failedOutcomes + inFlightFailed,
      remaining,
      reasons,
      error: `${error.message}.${inFlightNote}${remainingNote}`.trim(),
    };
  }

  private handleExit(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    if (this.phase === "executing" && !this.finalResult)
      clearProcessBrowseSummaryCache();
    this.closeTransport(false);
    if (this.finalResult) {
      const resolve = this.executeResolve;
      this.executeResolve = undefined;
      this.executeReject = undefined;
      resolve?.(this.finalResult);
    } else if (this.previewReject) {
      if (this.cancelled) this.rejectPreview(new BatchCancelledError());
      else
        this.rejectPreview(
          this.fatalError ??
            new Error(
              `Batch worker exited before preview completed (code ${code})`,
            ),
        );
    } else if (this.executeResolve) {
      const resolve = this.executeResolve;
      this.executeResolve = undefined;
      this.executeReject = undefined;
      resolve?.(
        this.abnormalResult(
          this.fatalError ??
            new Error(`Batch worker exited unexpectedly (code ${code})`),
        ),
      );
    } else if (this.phase === "await-auth") {
      this.fatalError ??= new Error(
        `Batch worker exited before execution (code ${code})`,
      );
      this.phase = "done";
    }
    this.resolveClosed();
  }

  private closeTransport(terminateWorker: boolean): void {
    if (!this.transportClosed) {
      this.transportClosed = true;
      try {
        this.snapshotChannel.port1.removeAllListeners();
        this.snapshotChannel.port1.close();
      } catch {
        /* already closed */
      }
    }
    if (terminateWorker && !this.exited) {
      void this.worker.terminate();
    }
  }
}

export function startBatchRunner(options: BatchRunnerOptions): BatchRunner {
  return new BatchRunner(options);
}
