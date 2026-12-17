import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  SubagentDelegationRequest,
  SubagentDelegationStatus,
  SubagentDelegationUpdate,
} from "@xzzpig/pi-subagents/delegation";
import { resolveChangePaths } from "./change-paths.ts";
import {
  DEFAULT_PLAN_REVIEW_TIMEOUT_SECONDS,
  loadOpsxConfig,
  PLAN_REVIEW_TERMINAL_GRACE_MS,
} from "./config.ts";
import { readPlanRevision } from "./plan-revision.ts";
import {
  loadReviewResponder,
  describeReviewSubmission,
  makeReviewResponder,
  trackReviewQuestions,
  type PlanReviewSupervisor,
} from "./plan-review-supervisor.ts";
import {
  projectRecords,
  type ProjectReviewDecision,
} from "./project-records.ts";

const GAP_TERMINAL_TIMEOUT_MS = 240_000;
const GAP_EXECUTION_TIMEOUT_MS = 239_000;
const terminalStatuses: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
  "tool_budget_exhausted",
  "structured_output_failed",
  "acceptance_failed",
  "invalid_request",
  "unavailable_context",
  "duplicate_node",
] satisfies SubagentDelegationStatus[]);

function matchesReviewTerminal(row: Record<string, unknown>, runId?: string) {
  if (typeof row.status !== "string" || !terminalStatuses.has(row.status))
    return false;
  if (!runId) return true;
  // Early native failures need not carry a run ID; a successful result must.
  return (
    row.runId === runId ||
    (row.runId === undefined && row.status !== "completed")
  );
}
const LIST_LIMIT = 32;
const TEXT_LIMIT = 4000;
const text = { type: "string", minLength: 1, maxLength: TEXT_LIMIT };
const list = { type: "array", maxItems: LIST_LIMIT, items: text };
const issueTypes = ["BLOCKER", "DECISION", "OVERREACH", "SUGGESTION"];
const issueSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "basis", "location", "description"],
  properties: {
    type: { type: "string", enum: issueTypes },
    basis: text,
    location: text,
    description: text,
  },
};
const schemas = {
  gap: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "findings"],
    properties: { summary: text, findings: list },
  },
  review: {
    type: "object",
    additionalProperties: false,
    required: ["verdict", "summary", "issues"],
    properties: {
      verdict: { enum: ["OKAY", "REJECT", "ITERATE"] },
      summary: text,
      issues: { ...list, items: issueSchema },
    },
  },
};
const agents = {
  gap: "opsx-gap-analysis",
  review: "opsx-plan-review",
} as const;
type ReviewKind = keyof typeof agents;
export interface NativePlanReviewInput {
  kind: ReviewKind;
  project: string;
  changeId: string;
  /** Must cover the same session, branch and live planning policy. */
  assertCurrent(): void;
  signal?: AbortSignal;
  supervisor?: PlanReviewSupervisor;
  agentPlanning?: boolean;
  replanId?: string;
  onProgress?: (update: SubagentDelegationUpdate) => void;
}

function reviewTimeouts(kind: ReviewKind, project: string) {
  if (kind === "gap")
    return {
      executionTimeoutMs: GAP_EXECUTION_TIMEOUT_MS,
      terminalTimeoutMs: GAP_TERMINAL_TIMEOUT_MS,
    };
  const { planReviewTimeoutSeconds = DEFAULT_PLAN_REVIEW_TIMEOUT_SECONDS } =
    loadOpsxConfig({ cwd: project });
  const executionTimeoutMs = planReviewTimeoutSeconds * 1000;
  return {
    executionTimeoutMs,
    terminalTimeoutMs: executionTimeoutMs + PLAN_REVIEW_TERMINAL_GRACE_MS,
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function terminalUsage(value: unknown) {
  const usage = record(record(value)?.usage);
  if (!usage) return undefined;
  const { input, output, cacheRead, cacheWrite, cost } = usage;
  if (
    ![input, output, cacheRead, cacheWrite, cost].every(
      (item) => typeof item === "number" && Number.isFinite(item) && item >= 0,
    )
  )
    return undefined;
  const [i, o, r, w, c] = [
    input,
    output,
    cacheRead,
    cacheWrite,
    cost,
  ] as number[];
  const totalTokens = i + o + r + w;
  if (!Number.isFinite(totalTokens)) return undefined;
  return {
    input: i,
    output: o,
    cacheRead: r,
    cacheWrite: w,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: c },
  };
}

function validatedText(value: unknown): string {
  if (typeof value === "string" && value.trim() && value.length <= TEXT_LIMIT)
    return value;
  throw new Error("Invalid text in native plan result.");
}

function validatedList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > LIST_LIMIT)
    throw new Error("Invalid findings in native plan result.");
  return value.map(validatedText);
}

function decodeTerminal(kind: ReviewKind, agent: string, value: unknown) {
  const row = record(value),
    result = record(row?.result),
    payload = record(result?.value);
  const reason =
    typeof row?.error === "string"
      ? row.error
          .replace(/\p{Cc}/gu, " ")
          .trim()
          .slice(0, 1024)
      : "";
  const detail = reason ? ` ${reason}` : "";
  const label =
    kind === "review" ? "Native plan review" : "Native gap analysis";
  if (row?.status === "timed_out")
    throw new Error(`${label} timed out without a verdict.${detail}`);
  if (row?.status === "cancelled")
    throw new Error(`${label} was cancelled without a verdict.${detail}`);
  if (
    row?.status !== "completed" ||
    row.exitCode !== 0 ||
    row.agent !== agent ||
    typeof row.runId !== "string" ||
    !row.runId ||
    result?.kind !== "structured" ||
    !payload
  )
    throw new Error(
      "No successful structured result from the requested native plan reviewer." +
        detail,
    );
  const summary = validatedText(payload.summary);
  if (kind === "gap")
    return {
      kind,
      runId: row.runId,
      summary,
      findings: validatedList(payload.findings),
    } as const;
  const verdict = payload.verdict;
  if (verdict !== "OKAY" && verdict !== "REJECT" && verdict !== "ITERATE")
    throw new Error("Invalid native plan verdict.");
  if (!Array.isArray(payload.issues) || payload.issues.length > LIST_LIMIT)
    throw new Error("Invalid review issue list.");
  const issues = payload.issues.map((item: unknown) => {
    const row = record(item);
    const type = validatedText(row?.type);
    if (!issueTypes.includes(type))
      throw new Error("Invalid review issue type.");
    return {
      type,
      basis: validatedText(row?.basis),
      location: validatedText(row?.location),
      description: validatedText(row?.description),
    };
  });
  if (
    (verdict === "OKAY") !==
    issues.every((issue) => issue.type === "SUGGESTION")
  )
    throw new Error("Native plan verdict does not agree with its blockers.");
  return { kind, runId: row.runId, summary, verdict, issues } as const;
}

function reviewProgressListener(
  matches: (row: Record<string, unknown>) => boolean,
  activeRun: () => string | undefined,
  notify: NonNullable<NativePlanReviewInput["onProgress"]>,
) {
  let displayedRun: string | undefined;
  return (value: unknown) => {
    const row = record(value);
    if (!row || !matches(row)) return;
    const runId = row.runId;
    if (typeof runId !== "string" || !runId) return;
    const expectedRun = activeRun() ?? displayedRun;
    if (expectedRun && expectedRun !== runId) return;
    displayedRun = runId;
    try {
      notify(value as SubagentDelegationUpdate);
    } catch {
      // Display updates never determine a review's terminal outcome.
    }
  };
}

async function awaitTerminal(
  events: ExtensionAPI["events"],
  request: SubagentDelegationRequest,
  terminalTimeoutMs: number,
  assertCurrent: () => void,
  signal?: AbortSignal,
  supervision?: {
    supervisor: PlanReviewSupervisor;
    changeId: string;
    revisionHash: string;
    artifactPaths: readonly string[];
    delegationReview: boolean;
  },
  onProgress?: NativePlanReviewInput["onProgress"],
) {
  const peer = await import("@xzzpig/pi-subagents/delegation");
  const register = supervision ? await loadReviewResponder(events) : undefined;
  assertCurrent();
  if (signal?.aborted)
    throw new Error("Native plan review was cancelled before dispatch.");
  const { requestId, ownerRunId, nodeId } = request;
  const identity = { requestId, ownerRunId, nodeId };
  return new Promise<unknown>((resolve, reject) => {
    const waiting = new AbortController();
    const questions = supervision
      ? trackReviewQuestions(supervision.supervisor)
      : undefined;
    let settled = false;
    let dispatched = false;
    let disposeResponder: (() => void) | undefined;
    let reviewingRun: string | undefined;
    function observeRun(runId: string) {
      reviewingRun ??= runId;
      return reviewingRun === runId;
    }
    function matchesRequest(row: Record<string, unknown>) {
      return (
        row.requestId === requestId &&
        row.ownerRunId === ownerRunId &&
        row.nodeId === nodeId
      );
    }
    const stopProgress =
      onProgress &&
      events.on(
        peer.SUBAGENT_DELEGATION_UPDATE_EVENT,
        reviewProgressListener(
          (row) => dispatched && !settled && matchesRequest(row),
          () => reviewingRun,
          onProgress,
        ),
      );
    const stop = events.on(peer.SUBAGENT_DELEGATION_RESPONSE_EVENT, (value) => {
      const row = record(value);
      if (
        !dispatched ||
        !row ||
        !matchesRequest(row) ||
        (supervision && !matchesReviewTerminal(row, reviewingRun))
      )
        return;
      if (row.status === "completed" && questions && !questions.complete()) {
        cancel(
          "Native plan review ended before its supervisor reply was confirmed delivered; no verdict was recorded.",
        );
        return;
      }
      if (cleanup()) resolve(value);
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    function cleanup() {
      if (settled) return false;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
      stop();
      stopProgress?.();
      waiting.abort();
      disposeResponder?.();
      return true;
    }
    function cancel(reason: string) {
      if (!cleanup()) return;
      try {
        if (dispatched)
          events.emit(peer.SUBAGENT_DELEGATION_CANCEL_EVENT, identity);
      } catch (error) {
        reject(
          new Error(`${reason} Native cancellation could not be requested.`, {
            cause: error,
          }),
        );
        return;
      }
      reject(new Error(reason));
    }
    function onAbort() {
      cancel("Native plan review was cancelled.");
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (register && supervision && questions) {
        const respond = makeReviewResponder({
          ...supervision,
          signal: waiting.signal,
          assertCurrent,
          agent: request.agent,
          observeRun,
        });
        const registration = register({
          scope: {
            ...identity,
            sessionId: supervision.supervisor.sessionId,
            agent: request.agent,
          },
          respond: (ask) => questions.respond(ask, respond),
          onFailure: (error) =>
            cancel(
              `Native plan review could not resolve a supervisor question: ${error.message}`,
            ),
        });
        disposeResponder = () => registration.dispose();
        if (settled) {
          disposeResponder();
          return;
        }
      }
      assertCurrent();
      deadline = setTimeout(
        () => cancel("Native plan review did not return a terminal result."),
        terminalTimeoutMs,
      );
      dispatched = true;
      events.emit(peer.SUBAGENT_DELEGATION_REQUEST_EVENT, request);
    } catch (error) {
      if (dispatched) {
        cancel("Native plan review could not be dispatched.");
      } else if (cleanup()) reject(error);
    }
  });
}

/** The caller supplies only a review request. It never submits the verdict. */
export async function runNativePlanReview(
  events: ExtensionAPI["events"],
  input: NativePlanReviewInput,
) {
  input.assertCurrent();
  const { projectRoot, changeId } = resolveChangePaths(
    input.project,
    input.changeId,
  );
  const version =
    input.kind === "review"
      ? readPlanRevision(projectRoot, changeId)
      : undefined;
  if (version && !input.supervisor)
    throw new Error(
      "Complete plan review requires an exact supervisor session.",
    );
  const delegationReview =
    input.kind === "review" && input.agentPlanning === true;
  const submission = version
    ? {
        changeId,
        revisionHash: version.revisionHash,
        artifactPaths: version.files.map(({ path }) => path),
        delegationReview,
      }
    : undefined;
  const supervision =
    submission && input.supervisor
      ? { ...submission, supervisor: input.supervisor }
      : undefined;
  const orchestrationCheck = delegationReview
    ? " Required review item: confirm that design.md has actual, actionable 委托编排, not an example or placeholder. Check task IDs against tasks.md, that prerequisite outputs and order are attainable, that context reuse is justified, and that parallel tasks have no dependency, shared writes or mutable-resource conflict. If no work safely overlaps, serial execution is valid. Missing or invalid orchestration is a blocker; return ITERATE or REJECT with specific issues, not OKAY."
    : "";
  const { executionTimeoutMs, terminalTimeoutMs } = reviewTimeouts(
    input.kind,
    projectRoot,
  );
  const requestId = randomUUID();
  const request = {
    requestId,
    ownerRunId: `opsx-review:${requestId}`,
    nodeId: `opsx:${input.kind}:${requestId}`,
    agent: agents[input.kind],
    task: submission
      ? `${describeReviewSubmission(submission)} Check requirement clarity, executable tasks and verifiable acceptance.${orchestrationCheck} Do not write any files. Return OKAY only if there are no blockers; classify every issue and cite its basis. Only SUGGESTION is non-blocking.`
      : `Read the available OpenSpec artifacts in openspec/changes/${changeId}/. Identify what is missing. Do not write any files. Return advisory findings only.`,
    context: "fresh",
    cwd: projectRoot,
    timeoutMs: executionTimeoutMs,
    artifacts: input.kind === "review",
    result: { kind: "structured", schema: schemas[input.kind] },
  } satisfies SubagentDelegationRequest;
  function assertSubmittedVersion() {
    input.assertCurrent();
    if (
      version &&
      readPlanRevision(projectRoot, changeId).revisionHash !==
        version.revisionHash
    )
      throw new Error(
        "Plan changed during the native review; request a new review.",
      );
  }
  const terminal = await awaitTerminal(
    events,
    request,
    terminalTimeoutMs,
    assertSubmittedVersion,
    input.signal,
    supervision,
    input.kind === "review" ? input.onProgress : undefined,
  );
  const result = decodeTerminal(input.kind, request.agent, terminal);
  const usage = terminalUsage(terminal);
  input.assertCurrent();
  if (input.signal?.aborted)
    throw new Error("Native plan review was cancelled.");
  const source = {
    requestId,
    ownerRunId: request.ownerRunId,
    nodeId: request.nodeId,
    runId: result.runId,
  };
  const records = projectRecords(projectRoot);
  if (result.kind === "gap") {
    records.writeAdvisory({
      changeId,
      summary: result.summary,
      findings: result.findings,
      source,
    });
    return { result, usage };
  }
  if (!version) throw new Error("Cannot determine the reviewed plan version.");
  assertSubmittedVersion();
  const decision: ProjectReviewDecision = {
    changeId,
    revisionHash: version.revisionHash,
    verdict: result.verdict,
    source,
    ...(delegationReview ? { scope: "delegation" } : {}),
    ...(input.replanId ? { replanId: input.replanId } : {}),
  };
  records.writeReview(decision);
  return { result, decision, usage };
}
