import { describe, expect, it, vi, onTestFinished } from "vitest";
import { renderPlanModeContract } from "../src/plan-flow.ts";

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus,
  SessionManager,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  SUBAGENT_DELEGATION_REQUEST_EVENT,
  SUBAGENT_DELEGATION_RESPONSE_EVENT,
  type SubagentDelegationRequest,
} from "@xzzpig/pi-subagents/delegation";
import {
  SUPERVISOR_RESPONDER_REGISTER_EVENT,
  type SupervisorResponderRegistrationRequest,
} from "@xzzpig/pi-subagents/supervisor-routing";
import { registerNativePlanReviewTool } from "../src/plan-review-tool.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import * as records from "../src/project-records.ts";
import { PREFIX } from "../src/conversation.ts";

describe("renderPlanModeContract", () => {
  it("names the change and the append-only planner discipline", () => {
    const contract = renderPlanModeContract("add-pi-openspec-x");
    expect(contract).toContain("[OPSX PLAN MODE change=add-pi-openspec-x]");
    for (const phrase of [
      "openspec status --change add-pi-openspec-x --json",
      "applyRequires",
      "requires",
      "openspec instructions <artifact>",
      "resolvedOutputPath",
      "template",
      "context",
      "rules",
      "Re-read completed dependency",
      "after each artifact",
      "Exclude requirements.md",
    ])
      expect(contract).toContain(phrase);
    expect(contract).not.toMatch(/openspec new change|apply workflow/);
    expect(contract).toContain("opsx-planner sandbox profile");
    expect(contract).toContain("opsx_review_spec with kind=gap");
    expect(contract).toContain("kind=review");
    expect(contract).not.toMatch(
      /approval dialog|opsx_plan_(?:verdict|gap_analysis)/,
    );
    expect(contract).toContain("Do not implement code");
    expect(contract).toContain(
      "`/opsx:flow implement` cannot start without a confirmed independent `OKAY` for the current plan revision",
    );
    expect(contract).toContain(
      "Passing strict validation, an older revision's `OKAY`, or user consent is not a substitute",
    );
    expect(contract).toContain(
      "Even after `OKAY`, only the user explicitly starts implementation",
    );
  });
});

it.each(["none", "first", "second"])(
  "完整审核只接受全部确认后的原运行裁决，缺失记录：%s",
  async (missing) => {
    const project = mkdtempSync(join(tmpdir(), "opsx-flow-"));
    onTestFinished(() => {
      vi.restoreAllMocks();
      rmSync(project, { recursive: true, force: true });
    });
    const changeId = "change-a";
    const dir = join(project, "openspec", "changes", changeId);
    mkdirSync(join(dir, "specs"), { recursive: true });
    for (const file of [
      "requirements.md",
      "proposal.md",
      "design.md",
      "tasks.md",
      "specs/fixture.md",
    ])
      writeFileSync(join(dir, file), file);
    const { revisionHash } = readPlanRevision(project, changeId);
    const store = records.projectRecords(project);
    vi.spyOn(records, "projectRecords").mockReturnValue(store);
    const write = vi.spyOn(store, "writeReview");
    const sessionManager = SessionManager.inMemory();
    const label = "[00000000] user: "; // SessionManager uses eight-character entry IDs.
    sessionManager.appendMessage({
      role: "user",
      content: "first ".padEnd(8099 - label.length, "x") + "\ncut",
      timestamp: 0,
    });
    sessionManager.appendMessage({
      role: "user",
      content: "second question",
      timestamp: 1,
    });
    const events = createEventBus();
    let registration: SupervisorResponderRegistrationRequest;
    events.on(SUPERVISOR_RESPONDER_REGISTER_EVENT, (data) => {
      registration = data as SupervisorResponderRegistrationRequest;
      registration.result = { ok: true, registration: { dispose: () => {} } };
    });
    const dispatch = vi.fn(async (request: SubagentDelegationRequest) => {
      const { agent, requestId, ownerRunId, nodeId } = request;
      const runId = "original";
      for (const query of ["first", "second"]) {
        const identity = { agent, runId, childIndex: 0, requestId: query };
        const outcome = await registration.respond({
          ...identity,
          reason: "need_decision",
          message: PREFIX + JSON.stringify({ query }),
          signal: new AbortController().signal,
        });
        if (outcome.kind !== "reply") throw new Error("missing reply");
        if (query === "first") expect(outcome.message).toMatch(/\n$/);
        if (missing !== query)
          sessionManager.appendCustomEntry("subagent_supervisor_reply", {
            ...identity,
            message: outcome.message.trim(),
          });
      }
      expect(write).not.toHaveBeenCalled();
      events.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
        agent,
        requestId,
        ownerRunId,
        nodeId,
        runId,
        status: "completed",
        exitCode: 0,
        result: {
          kind: "structured",
          value: {
            verdict: "ITERATE",
            summary: "Need coverage",
            issues: [
              {
                type: "BLOCKER",
                basis: "confirmed",
                location: "tasks.md",
                description: "Missing acceptance test",
              },
            ],
          },
        },
      });
    });
    events.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (data) => {
      void dispatch(data as SubagentDelegationRequest).catch((error) =>
        registration.onFailure?.(error),
      );
    });
    const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
    registerNativePlanReviewTool(
      { events, registerTool: registerTool as ExtensionAPI["registerTool"] },
      {
        planning: () => ({
          changeId,
          project,
          mode: "plan",
          token: "fixture",
          assertCurrent: () => {},
        }),
      },
    );
    const tool = registerTool.mock.calls[0]![0];
    const run = tool.execute(
      "review",
      { kind: "review" },
      undefined,
      undefined,
      { sessionManager } as unknown as ExtensionToolContext,
    );
    if (missing === "none") {
      await expect(run).resolves.toMatchObject({
        details: { revisionHash, result: { verdict: "ITERATE" } },
      });
      expect(write).toHaveBeenCalledOnce();
      expect(store.readReview(changeId, revisionHash)).toMatchObject({
        verdict: "ITERATE",
        source: { runId: "original" },
      });
    } else {
      await expect(run).rejects.toThrow(
        /before its supervisor reply was confirmed delivered/,
      );
      expect(write).not.toHaveBeenCalled();
      expect(store.readReview(changeId, revisionHash)).toBeUndefined();
    }
    expect(dispatch).toHaveBeenCalledOnce();
  },
);
