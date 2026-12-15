import { captureConversation } from "./conversation.ts";
import { stripVTControlCharacters } from "node:util";
import { lit, obj, union } from "@earendil-works/pi-schema";
import {
  truncateToVisualLines,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { SubagentDelegationUpdate } from "@xzzpig/pi-subagents/delegation";
import type { registerPlanEntry } from "./plan-entry.ts";
import { publishLifecycle } from "./lifecycle.ts";
import { runNativePlanReview } from "./native-plan-review.ts";
import {
  captureReviewBridgePolicy,
  createReviewResponder,
  reviewForkPoint,
  providerPrefix,
  reviewAffinity,
  type ReviewRequest,
  confirmsNativeReviewReply,
} from "./plan-review-supervisor.ts";

export const OPSX_REVIEW_SPEC_TOOL = "opsx_review_spec";

const parameters = obj({ kind: union([lit("gap"), lit("review")]) });

type ReviewToolDetails =
  | { progress: { text: string; recent: string } }
  | {
      result: Awaited<ReturnType<typeof runNativePlanReview>>["result"];
      revisionHash?: string;
      scope?: "delegation";
    };

function displayText(text: string) {
  return stripVTControlCharacters(text).replace(/[\p{Cf}\p{Cc}]/gu, (char) =>
    char === "\n" ? "\n" : " ",
  );
}

function displayLines(
  text: string,
  limit = 3,
  keep: "start" | "end" = "start",
) {
  return {
    invalidate() {},
    render(width: number) {
      return truncateToVisualLines(text, limit, width, 0, keep).visualLines;
    },
  };
}

function reviewProgressDetails(
  changeId: string,
  startedAt: number,
  update?: SubagentDelegationUpdate,
) {
  const elapsed = Math.floor((performance.now() - startedAt) / 1000);
  const tool =
    typeof update?.currentTool === "string"
      ? displayText(update.currentTool.slice(0, 80)).replace(/\n/g, " ").trim()
      : "";
  let phase = update ? "Reviewing" : "Starting reviewer";
  if (tool) phase = `Running ${tool}`;
  const text = `${changeId} · ${phase} · ${elapsed}s · /subagents-fleet`;
  const lines = Array.isArray(update?.recentOutputLines)
    ? update.recentOutputLines.slice(-5)
    : [];
  const recent = lines.length ? lines : [update?.recentOutput];
  return {
    progress: {
      text,
      recent: recent
        .flatMap((line) =>
          typeof line === "string" ? [displayText(line.slice(-500))] : [],
        )
        .join("\n")
        .trim(),
    },
  };
}

const renderReviewResult: NonNullable<
  ToolDefinition<typeof parameters, ReviewToolDetails>["renderResult"]
> = (value, { expanded, isPartial }, theme, context) => {
  const details = value.details;
  if (isPartial && details && "progress" in details) {
    const { text, recent } = details.progress;
    const header = displayLines(theme.fg("muted", text));
    if (!expanded || !recent) return header;
    const preview = displayLines(recent, 5, "end");
    return {
      invalidate() {},
      render(width) {
        return [...header.render(width), ...preview.render(width)];
      },
    };
  }
  const text = value.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
  const [first = "", ...rest] = displayText(text).split("\n");
  const verdict =
    details && "result" in details && details.result.kind === "review"
      ? details.result.verdict
      : undefined;
  let heading = first;
  if (context.isError) heading = theme.fg("error", first);
  else if (verdict)
    heading = theme.fg(verdict === "OKAY" ? "success" : "warning", first);
  return displayLines([heading, ...rest].join("\n"), expanded ? Infinity : 6);
};

/** Requests a review only; no tool parameter can supply a verdict or version. */
export function registerNativePlanReviewTool(
  pi: Pick<ExtensionAPI, "registerTool" | "events"> &
    Partial<Pick<ExtensionAPI, "on">>,
  plan: Pick<ReturnType<typeof registerPlanEntry>, "planning">,
  beginReview?: (sessionId: string, token: string) => (() => void) | undefined,
) {
  // Keep only the current request view, not a serialization of the parent session.
  const requests = new Map<string, ReviewRequest>();
  pi.on?.("context_with_system", (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    requests.set(id, { messages: event.messages });
  });
  pi.on?.("before_provider_headers", ({ headers }, ctx) => {
    const request = requests.get(ctx.sessionManager.getSessionId());
    if (request && !request.calls)
      request.affinity = reviewAffinity(ctx.model, headers);
  });
  pi.on?.("before_provider_request", (event, ctx) => {
    const request = requests.get(ctx.sessionManager.getSessionId());
    if (request && !request.calls) request.wire = providerPrefix(event.payload);
  });
  pi.on?.("message_end", ({ message }, ctx) => {
    if (message.role !== "assistant") return;
    const id = ctx.sessionManager.getSessionId();
    const request = requests.get(id);
    if (!request) return;
    const calls = message.content.flatMap((part) =>
      part.type === "toolCall" && part.name === OPSX_REVIEW_SPEC_TOOL
        ? [part.id]
        : [],
    );
    const source = request.affinity;
    if (
      source &&
      (source.provider !== message.provider ||
        source.api !== message.api ||
        source.id !== message.model)
    )
      request.affinity = undefined;
    if (calls.length) request.calls = calls;
    else requests.delete(id);
  });
  pi.on?.("agent_end", (_, ctx) => {
    requests.delete(ctx.sessionManager.getSessionId());
  });
  pi.on?.("session_shutdown", (_, ctx) => {
    requests.delete(ctx.sessionManager.getSessionId());
  });
  const inProgress = new Set<string>();
  const assertBridgePolicy = captureReviewBridgePolicy();
  pi.registerTool<typeof parameters, ReviewToolDetails>({
    name: OPSX_REVIEW_SPEC_TOOL,
    label: "OpenSpec independent review",
    description:
      "While planning: request read-only intermediate gap analysis or full independent review of the current change. The native child returns the result; do not transcribe or supply your own verdict.",
    parameters,
    renderCall(args, theme) {
      const gap =
        args &&
        typeof args === "object" &&
        "kind" in args &&
        args.kind === "gap";
      const title = gap ? "OpenSpec gap analysis" : "OpenSpec plan review";
      return displayLines(theme.fg("toolTitle", theme.bold(title)));
    },
    renderResult: renderReviewResult,
    async execute(callId, { kind }, signal, onUpdate, ctx) {
      // Keep the call associated with the exact live planner, not just a change name.
      const scope = plan.planning(ctx, "planning");
      if (!scope)
        throw new Error("This session has no active OpenSpec planner.");
      const id = ctx.sessionManager.getSessionId();
      if (inProgress.has(id))
        throw new Error(
          "This planner already has an independent review running.",
        );
      const branchAtStart = ctx.sessionManager.getBranch();
      const prefix = branchAtStart.map(({ id }) => id);
      const request = requests.get(id);
      const responder =
        kind === "review"
          ? createReviewResponder(
              ctx,
              reviewForkPoint(branchAtStart, callId),
              request?.calls?.includes(callId) ? request : undefined,
            )
          : undefined;
      inProgress.add(id);
      let endReview: (() => void) | undefined;
      try {
        if (kind === "review") endReview = beginReview?.(id, scope.token);
        const startedAt = performance.now();
        const showProgress =
          kind === "review" && onUpdate
            ? (update?: SubagentDelegationUpdate) => {
                const details = reviewProgressDetails(
                  scope.changeId,
                  startedAt,
                  update,
                );
                onUpdate({
                  content: [{ type: "text", text: details.progress.text }],
                  details,
                });
              }
            : undefined;
        showProgress?.();
        const { result, decision, usage } = await runNativePlanReview(
          pi.events,
          {
            ...scope,
            kind,
            signal,
            onProgress: showProgress,
            assertCurrent() {
              scope.assertCurrent();
              if (kind === "review") assertBridgePolicy();
              const branch = ctx.sessionManager.getBranch();
              if (
                ctx.sessionManager.getSessionId() !== id ||
                !prefix.every((entryId, i) => branch[i]?.id === entryId)
              )
                throw new Error(
                  "The plan review branch changed; request a new review.",
                );
            },
            supervisor:
              kind === "review"
                ? {
                    sessionId: id,
                    confirmsReply: (reply) =>
                      confirmsNativeReviewReply(
                        ctx.sessionManager.getBranch(),
                        reply,
                      ),
                    answer: responder?.answer,
                    query: captureConversation(branchAtStart),
                  }
                : undefined,
          },
        );
        if (decision)
          publishLifecycle(pi.events, {
            type: "review_verdict",
            change: scope.changeId,
            verdict: decision.verdict,
            revisionHash: decision.revisionHash,
          });
        const content =
          result.kind === "gap"
            ? `Advisory only; does not authorize implementation.\n${result.summary}\n${result.findings.map((line) => `- ${line}`).join("\n")}`
            : `Independent verdict: ${result.verdict}.\n${result.summary}\n${result.issues.map(({ type, basis, location, description }) => `- [${type}] ${location}: ${description} (${basis})`).join("\n")}`;
        let nextStep = "";
        if (result.kind === "review" && decision) {
          if (decision.verdict !== "OKAY") {
            const pause = result.issues.some(
              (issue) =>
                issue.type === "DECISION" || issue.type === "OVERREACH",
            );
            nextStep =
              "\n\nOPSX next step: " +
              (pause
                ? "Stop automatic re-review. Explain the original requirement, conflict or scope growth and options including simplification; ask_user before continuing. Do not re-ask rejected directions without new facts."
                : "If this is a repeated blocker or another mechanism to defend a previous addition, stop and ask_user about the original intent and options. Otherwise fix actual defects, then call `opsx_review_spec` with `kind=review` on the revised plan before ending this turn.") +
              " `/opsx:flow implement` cannot start without a confirmed independent `OKAY` for the current plan revision. Strict validation, older approval or user consent cannot substitute.";
          } else if (result.issues.length) {
            nextStep =
              "\n\nAfter approval, offer only relevant suggestions not already declined, explaining benefits and costs. Use one ask_user multi-select for independent options, including none. None preserves OKAY. If accepted, confirm any requirements diff and re-review the changed version.";
          }
        }
        return {
          content: [{ type: "text", text: content + nextStep }],
          ...(usage ? { usage } : {}),
          details: {
            result,
            ...(decision
              ? {
                  revisionHash: decision.revisionHash,
                  ...(decision.scope ? { scope: decision.scope } : {}),
                }
              : {}),
          },
        };
      } finally {
        try {
          await responder?.dispose();
        } finally {
          inProgress.delete(id);
          endReview?.();
        }
      }
    },
  });
}
