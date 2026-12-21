import {
  parentPort,
  receiveMessageOnPort,
  workerData,
  type MessagePort,
} from "node:worker_threads";
import { execute } from "./execute.ts";
import { preview, releaseBatchIndex, type Request } from "./plan.ts";
import { subscribeMutations } from "../mutation-events.ts";
import type {
  BatchExecuteSummary,
  BatchPreviewSummary,
  BatchProgressEvent,
  BatchRequestData,
  HostSnapshotProvider,
  HostSnapshotRequestMessage,
  HostSnapshotResponseMessage,
  MainToWorkerMessage,
  TreePermitDecision,
  TreePermitProvider,
  TreePermitRequest,
  WorkerToMainMessage,
} from "./protocol.ts";

interface WorkerInput {
  agentDir: string;
  snapshotPort: MessagePort;
  snapshotTimeoutMs?: number;
}

const input = workerData as WorkerInput;
const parent = parentPort;
if (!parent) throw new Error("Batch worker requires a parent port");
const port: MessagePort = parent;
const snapshotPort = input.snapshotPort;
if (!snapshotPort) throw new Error("Batch worker requires a snapshot port");
const snapshotTimeoutMs =
  typeof input.snapshotTimeoutMs === "number" && input.snapshotTimeoutMs > 0
    ? input.snapshotTimeoutMs
    : 5000;

let nextSnapshotId = 0;
const host: HostSnapshotProvider = {
  snapshot(checkpoint) {
    const id = ++nextSnapshotId;
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const request: HostSnapshotRequestMessage = {
      type: "snapshot-request",
      id,
      ...(checkpoint === undefined ? {} : { checkpoint }),
      signal: signal.buffer as SharedArrayBuffer,
    };
    snapshotPort.postMessage(request);
    const status = Atomics.wait(signal, 0, 0, snapshotTimeoutMs);
    if (status === "timed-out")
      throw new Error("Host snapshot request timed out");
    while (true) {
      const item = receiveMessageOnPort(snapshotPort);
      if (!item) throw new Error("Host snapshot response missing");
      const message = item.message as HostSnapshotResponseMessage;
      if (message?.type !== "snapshot-response" || message.id !== id) continue;
      if (message.error) throw new Error(message.error);
      if (!message.snapshot) throw new Error("Invalid host snapshot response");
      return message.snapshot;
    }
  },
};

function post(message: WorkerToMainMessage): void {
  port.postMessage(message);
}
function postProgress(event: BatchProgressEvent): void {
  post({ type: "progress", event });
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const unsubscribe = subscribeMutations((result) => {
  post({ type: "mutation", result });
});

let cancelled = false;
let authorizeResolver: ((authorized: boolean) => void) | undefined;
let permitResolver: ((decision: TreePermitDecision) => void) | undefined;
let phase: "idle" | "preview" | "await-auth" | "execute" | "done" = "idle";

const permits: TreePermitProvider = {
  acquire(request: TreePermitRequest) {
    if (cancelled)
      return Promise.resolve({ allowed: false, reason: "stopped" });
    return new Promise<TreePermitDecision>((resolve) => {
      permitResolver = resolve;
      post({ type: "permit-request", request });
    });
  },
};

function closeSnapshot(): void {
  try {
    snapshotPort.close();
  } catch {
    /* already closed */
  }
}
function closeWorker(): void {
  unsubscribe();
  closeSnapshot();
  try {
    port.close();
  } catch {
    /* already closed */
  }
}

async function runPreview(request: BatchRequestData): Promise<void> {
  phase = "preview";
  const req: Request = {
    cwd: request.cwd,
    all: request.all,
    cutoff: request.cutoff,
    current: () => host.snapshot("current").current,
  };
  let batch: Awaited<ReturnType<typeof preview>> | undefined;
  try {
    batch = await preview(req, { host, progress: postProgress });
    if (cancelled) {
      releaseBatchIndex(batch.index);
      closeWorker();
      return;
    }
    phase = "await-auth";
    const summary: BatchPreviewSummary = {
      trees: batch.trees.map((tree) => ({
        root: tree.root,
        sessions: tree.snapshot.size,
      })),
      skipped: batch.skipped,
      location: batch.location,
      target: batch.target,
      archiveConfig: batch.archiveConfig,
      treeCount: batch.trees.length,
      sessionCount: batch.trees.reduce(
        (count, tree) => count + tree.snapshot.size,
        0,
      ),
    };
    post({ type: "preview-result", summary });
    const authorized = await new Promise<boolean>((resolve) => {
      authorizeResolver = resolve;
    });
    authorizeResolver = undefined;
    if (!authorized || cancelled) {
      releaseBatchIndex(batch.index);
      closeWorker();
      return;
    }
    phase = "execute";
    const result = await execute(batch, {
      host,
      permits,
      progress: postProgress,
      onTreeResult: (outcome) => post({ type: "tree-result", outcome }),
    });
    releaseBatchIndex(batch.index);
    batch = undefined;
    phase = "done";
    const summaryResult: BatchExecuteSummary = {
      completed: result.completed,
      skipped: result.skipped,
      failed: result.failed,
      remaining: result.remaining,
      reasons: [...result.reasons],
      error: result.error,
    };
    closeSnapshot();
    post({ type: "execute-result", result: summaryResult });
    // The main thread closes the port and terminates the worker after the
    // final message is delivered, keeping message ordering deterministic.
  } catch (error) {
    if (batch) releaseBatchIndex(batch.index);
    closeSnapshot();
    const errorPhase =
      phase === "preview" || phase === "await-auth" ? "preview" : "execute";
    post({
      type: "error",
      phase: errorPhase,
      message: errorMessage(error),
    });
    process.exitCode = 1;
  }
}

port.on("message", (message: MainToWorkerMessage) => {
  if (!message || typeof message !== "object") return;
  switch (message.type) {
    case "preview":
      if (phase !== "idle") return;
      void runPreview(message.request);
      break;
    case "authorize":
      if (authorizeResolver) {
        const resolve = authorizeResolver;
        authorizeResolver = undefined;
        resolve(true);
      }
      break;
    case "cancel":
      cancelled = true;
      if (authorizeResolver) {
        const resolve = authorizeResolver;
        authorizeResolver = undefined;
        resolve(false);
      }
      if (permitResolver) {
        const resolve = permitResolver;
        permitResolver = undefined;
        resolve({ allowed: false, reason: "stopped" });
      }
      if (phase === "idle" || phase === "await-auth") closeWorker();
      break;
    case "permit":
      if (permitResolver) {
        const resolve = permitResolver;
        permitResolver = undefined;
        resolve(message.decision);
      }
      break;
  }
});
