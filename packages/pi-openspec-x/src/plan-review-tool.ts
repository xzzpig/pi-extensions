import { lit, obj, union } from "@earendil-works/pi-schema";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { registerPlanEntry } from "./plan-entry.ts";
import { publishLifecycle } from "./lifecycle.ts";
import { runNativePlanReview } from "./native-plan-review.ts";
import {
  captureReviewBridgePolicy,
  captureReviewAnswer,
  confirmsNativeReviewReply,
} from "./plan-review-supervisor.ts";

export const OPSX_REVIEW_SPEC_TOOL = "opsx_review_spec";

/** Requests a review only; no tool parameter can supply a verdict or version. */
export function registerNativePlanReviewTool(
  pi: Pick<ExtensionAPI, "registerTool" | "events">,
  plan: Pick<ReturnType<typeof registerPlanEntry>, "planning">,
) {
  const inProgress = new Set<string>();
  const assertBridgePolicy = captureReviewBridgePolicy();
  pi.registerTool({
    name: OPSX_REVIEW_SPEC_TOOL,
    label: "OpenSpec independent review",
    description:
      "While planning: request read-only intermediate gap analysis or full independent review of the current change. The native child returns the result; do not transcribe or supply your own verdict.",
    parameters: obj({ kind: union([lit("gap"), lit("review")]) }),
    async execute(_id, { kind }, signal, _update, ctx) {
      // Keep the call associated with the exact live planner, not just a change name.
      const scope = plan.planning(ctx);
      if (!scope)
        throw new Error("This session has no active OpenSpec planner.");
      const id = ctx.sessionManager.getSessionId();
      if (inProgress.has(id))
        throw new Error(
          "This planner already has an independent review running.",
        );
      const prefix =
        kind === "review"
          ? ctx.sessionManager.getBranch().map(({ id: entryId }) => entryId)
          : undefined;
      inProgress.add(id);
      try {
        const { result, decision } = await runNativePlanReview(pi.events, {
          ...scope,
          kind,
          signal,
          assertCurrent() {
            scope.assertCurrent();
            if (prefix) {
              assertBridgePolicy();
              const branch = ctx.sessionManager.getBranch();
              if (
                ctx.sessionManager.getSessionId() !== id ||
                !prefix.every((entryId, i) => branch[i]?.id === entryId)
              )
                throw new Error(
                  "The plan review branch changed; request a new review.",
                );
            }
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
                  answer: captureReviewAnswer(ctx),
                }
              : undefined,
        });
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
            : `Independent verdict: ${result.verdict}.\n${result.summary}\n${result.issues.map((line) => `- ${line}`).join("\n")}`;
        return {
          content: [{ type: "text", text: content }],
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
        inProgress.delete(id);
      }
    },
  });
}
