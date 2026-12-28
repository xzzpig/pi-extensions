import { captureConversation, PREFIX } from "../src/conversation.ts";
import { normalizeContext } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  confirmsNativeReviewReply,
  decodeReviewReply,
  providerPrefix,
  reviewAffinity,
  withReviewAffinity,
  withProviderPrefix,
  forkReviewBranch,
  reviewForkPoint,
} from "../src/plan-review-supervisor.ts";
import { EventEmitter } from "node:events";
import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  registerNativePlanReviewTool,
  OPSX_REVIEW_SPEC_TOOL,
} from "../src/plan-review-tool.ts";
import { OPSX_LIFECYCLE_CHANNEL } from "../src/lifecycle.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  SUBAGENT_DELEGATION_REQUEST_EVENT as requestEvent,
  SUBAGENT_DELEGATION_RESPONSE_EVENT as responseEvent,
  SUBAGENT_DELEGATION_CANCEL_EVENT as cancelEvent,
  SUBAGENT_DELEGATION_UPDATE_EVENT as updateEvent,
  type SubagentDelegationRequest,
} from "@xzzpig/pi-subagents/delegation";
import {
  SUPERVISOR_RESPONDER_REGISTER_EVENT as registerEvent,
  type SupervisorResponderRegistrationRequest,
} from "@xzzpig/pi-subagents/supervisor-routing";
import { runNativePlanReview } from "../src/native-plan-review.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import { projectRecords } from "../src/project-records.ts";

let project: string;
const changeId = "change-a";
beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-native-plan-review-"));
});
afterEach(() => {
  fs.rmSync(project, { recursive: true, force: true });
});
function files() {
  const change = path.join(project, "openspec", "changes", changeId);
  fs.mkdirSync(path.join(change, "specs"), { recursive: true });
  for (const filename of [
    "proposal.md",
    "requirements.md",
    "design.md",
    "tasks.md",
  ])
    fs.writeFileSync(path.join(change, filename), `${filename}\n`);
  fs.writeFileSync(path.join(change, "specs", "fixture.md"), "fixture scope\n");
  return change;
}
const approved = {
  kind: "structured",
  value: { summary: "Looks good", verdict: "OKAY", issues: [] },
};
function transport(
  handler: (
    request: SubagentDelegationRequest,
    result: (overrides?: object) => void,
    bus: EventEmitter,
  ) => void,
  supportsResponder = true,
) {
  const bus = new EventEmitter();
  const dispose = vi.fn();
  let registration: SupervisorResponderRegistrationRequest | undefined;
  if (supportsResponder)
    bus.on(registerEvent, (value: SupervisorResponderRegistrationRequest) => {
      registration = value;
      value.result = { ok: true, registration: { dispose } };
    });
  bus.on(requestEvent, (request: SubagentDelegationRequest) => {
    handler(
      request,
      (overrides) =>
        bus.emit(responseEvent, {
          requestId: request.requestId,
          ownerRunId: request.ownerRunId,
          nodeId: request.nodeId,
          runId: "run-1",
          status: "completed",
          exitCode: 0,
          agent: request.agent,
          result: approved,
          ...overrides,
        }),
      bus,
    );
  });
  return {
    events: {
      on(channel: string, listener: (data: unknown) => void) {
        bus.on(channel, listener);
        return () => {
          bus.off(channel, listener);
        };
      },
      emit(channel: string, data: unknown) {
        bus.emit(channel, data);
      },
    },
    bus,
    dispose,
    registration: () => registration,
  };
}
const current = () => {};

test("dispatches one native request and persists only the exact paired review version", async () => {
  const change = files(),
    { revisionHash } = readPlanRevision(project, changeId);
  const handle = vi.fn((req, reply) => {
    expect(req).toMatchObject({
      agent: "opsx-plan-review",
      result: { kind: "structured" },
    });
    expect(req.task).toContain(revisionHash);
    expect(req.task).not.toContain("Required review item");
    reply({ nodeId: "wrong-node", status: "failed" });
    reply();
  });
  const { events, bus } = transport(handle);
  await expect(
    runNativePlanReview(events, {
      kind: "review",
      supervisor: { sessionId: "fixture" },
      project,
      changeId,
      assertCurrent: current,
    }),
  ).resolves.toMatchObject({
    decision: { verdict: "OKAY", revisionHash, source: { runId: "run-1" } },
  });
  expect(handle).toHaveBeenCalledTimes(1);
  expect(
    projectRecords(project).readReview(changeId, revisionHash)?.scope,
  ).toBeUndefined();
  expect(bus.listenerCount(responseEvent)).toBe(0);
  expect(
    projectRecords(project).readReview(changeId, revisionHash)?.verdict,
  ).toBe("OKAY");
  expect(fs.readdirSync(change).sort()).toEqual([
    "design.md",
    "proposal.md",
    "requirements.md",
    "specs",
    "tasks.md",
  ]);
});

test("mid-plan gap findings use their own role and never become a version decision", async () => {
  const handle = vi.fn((req, reply) => {
    expect(req.agent).toBe("opsx-gap-analysis");
    reply({
      result: {
        kind: "structured",
        value: { summary: "Missing", findings: ["Add tasks"] },
      },
    });
  });
  const { events } = transport(handle);
  const result = await runNativePlanReview(events, {
    kind: "gap",
    project,
    changeId,
    assertCurrent: current,
  });
  expect(result).toMatchObject({
    result: { kind: "gap", findings: ["Add tasks"] },
  });
  expect(result).not.toHaveProperty("decision");
  expect(projectRecords(project).readAdvisory(changeId)).toMatchObject({
    findings: ["Add tasks"],
    source: { runId: "run-1" },
  });
  expect(fs.existsSync(path.join(project, ".pi", "opsx", "reviews"))).toBe(
    false,
  );
});

test.each([
  ["failed", "Sandbox refused reviewer", /Sandbox refused reviewer/],
  ["cancelled", undefined, /cancelled without a verdict\.$/],
  ["timed_out", undefined, /timed out without a verdict\.$/],
] as const)(
  "preserves the native %s diagnostic without accepting a verdict",
  async (status, error, expected) => {
    files();
    const { revisionHash } = readPlanRevision(project, changeId);
    const { events } = transport((_req, reply) => reply({ status, error }));
    await expect(
      runNativePlanReview(events, {
        kind: "review",
        supervisor: { sessionId: "fixture" },
        project,
        changeId,
        assertCurrent: current,
      }),
    ).rejects.toThrow(expected);
    expect(
      projectRecords(project).readReview(changeId, revisionHash),
    ).toBeUndefined();
  },
);

test.each([
  ["cancelled", undefined, /gap analysis was cancelled without a verdict\.$/],
  [
    "timed_out",
    "runner deadline",
    /gap analysis timed out without a verdict\. runner deadline$/,
  ],
] as const)("preserves gap %s", async (status, error, expected) => {
  files();
  const { events } = transport((_req, reply) => reply({ status, error }));
  await expect(
    runNativePlanReview(events, {
      kind: "gap",
      project,
      changeId,
      assertCurrent: current,
    }),
  ).rejects.toThrow(expected);
  expect(projectRecords(project).readAdvisory(changeId)).toBeUndefined();
});

test.each([
  { status: "failed" },
  { exitCode: 1 },
  { agent: "ordinary" },
  { runId: undefined },
  { result: { kind: "text", text: "OKAY" } },
  {
    result: {
      kind: "structured",
      value: { summary: "Wrong", verdict: "OKAY", issues: ["blocker"] },
    },
  },
])(
  "refuses a structurally incomplete or unsuccessful terminal response: %o",
  async (invalid) => {
    files();
    const { revisionHash } = readPlanRevision(project, changeId);
    const { events } = transport((_req, reply) => reply(invalid));
    await expect(
      runNativePlanReview(events, {
        kind: "review",
        supervisor: { sessionId: "fixture" },
        project,
        changeId,
        assertCurrent: current,
      }),
    ).rejects.toThrow();
    expect(
      projectRecords(project).readReview(changeId, revisionHash),
    ).toBeUndefined();
  },
);

test.each(["version", "context"] as const)(
  "does not save native success when %s changes while the child runs",
  async (change) => {
    const dir = files(),
      { revisionHash } = readPlanRevision(project, changeId);
    let live = true;
    const { events } = transport((_req, reply) => {
      if (change === "version")
        fs.writeFileSync(path.join(dir, "design.md"), "changed plan");
      else live = false;
      reply();
    });
    const assertCurrent = () => {
      if (!live) throw new Error("Planning context changed.");
    };
    await expect(
      runNativePlanReview(events, {
        kind: "review",
        supervisor: { sessionId: "fixture" },
        project,
        changeId,
        assertCurrent,
      }),
    ).rejects.toThrow(/changed/);
    expect(
      projectRecords(project).readReview(changeId, revisionHash),
    ).toBeUndefined();
  },
);

test("abort cancels the exact native request and ignores a late result", async () => {
  files();
  const controller = new AbortController();
  const cancelled = vi.fn();
  const progress = vi.fn();
  const { events, bus } = transport((req, reply, peer) => {
    peer.once(cancelEvent, (identity) => {
      cancelled(identity);
      expect(identity).toEqual({
        requestId: req.requestId,
        ownerRunId: req.ownerRunId,
        nodeId: req.nodeId,
      });
      reply();
    });
    controller.abort();
  });
  await expect(
    runNativePlanReview(events, {
      kind: "review",
      supervisor: { sessionId: "fixture" },
      project,
      changeId,
      assertCurrent: current,
      signal: controller.signal,
      onProgress: progress,
    }),
  ).rejects.toThrow(/cancelled/);
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(bus.listenerCount(responseEvent)).toBe(0);
  expect(bus.listenerCount(updateEvent)).toBe(0);
  expect(fs.existsSync(path.join(project, ".pi"))).toBe(false);
});

test.each([
  ["completed", "OKAY", undefined],
  ["completed", "OKAY", "SUGGESTION"],
  ["completed", "ITERATE", "OVERREACH"],
  ["completed", "ITERATE", "DECISION"],
  ["completed", "ITERATE", undefined],
  ["completed", "REJECT", undefined],
  ["failed", "ITERATE", undefined],
  ["cancelled", "REJECT", undefined],
] as const)(
  "closes the review display and returns appropriate guidance for %s / %s",
  async (terminal, verdict, issueType) => {
    files();
    const phases: string[] = [];
    const { events } = transport((request, reply) => {
      if (request.agent === "opsx-gap-analysis") {
        expect(phases).toEqual([]);
        reply({
          result: {
            kind: "structured",
            value: { summary: "Advisory", findings: [] },
          },
        });
      } else {
        expect(phases).toEqual(["reviewing"]);
        reply({
          status: terminal,
          result: {
            kind: "structured",
            value: {
              summary: "Native review summary",
              verdict,
              issues:
                verdict === "OKAY" && !issueType
                  ? []
                  : [
                      {
                        type: issueType ?? "BLOCKER",
                        basis: "confirmed",
                        location: "tasks.md",
                        description: "Missing acceptance test",
                      },
                    ],
            },
          },
        });
      }
    });
    const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
    registerNativePlanReviewTool(
      {
        events,
        registerTool: (tool) => {
          registerTool(
            tool as unknown as Parameters<ExtensionAPI["registerTool"]>[0],
          );
        },
      },
      {
        planning: () => ({
          changeId,
          project,
          mode: "plan",
          token: "planner",
          assertCurrent: current,
        }),
      },
      (sessionId, token) => {
        expect([sessionId, token]).toEqual(["fixture", "planner"]);
        phases.push("reviewing");
        return () => {
          phases.push("finished");
        };
      },
    );
    const tool = registerTool.mock.calls[0]![0];
    const ctx = {
      sessionManager: { getSessionId: () => "fixture", getBranch: () => [] },
    } as unknown as ExtensionToolContext;
    const gap = await tool.execute(
      "gap",
      { kind: "gap" },
      undefined,
      undefined,
      ctx,
    );
    expect(gap.content[0]).toMatchObject({
      text: expect.stringContaining("Advisory only"),
    });
    expect(gap.content[0]).not.toMatchObject({
      text: expect.stringContaining("OPSX next step:"),
    });
    const run = tool.execute(
      "review",
      { kind: "review" },
      undefined,
      undefined,
      ctx,
    );
    const { revisionHash } = readPlanRevision(project, changeId);
    if (terminal === "completed") {
      const review = await run;
      const issues =
        verdict === "OKAY" && !issueType
          ? []
          : [
              {
                type: issueType ?? "BLOCKER",
                basis: "confirmed",
                location: "tasks.md",
                description: "Missing acceptance test",
              },
            ];
      expect(review.details).toMatchObject({
        result: { verdict, summary: "Native review summary", issues },
        revisionHash,
      });
      expect(review.content[0]).toMatchObject({
        text: expect.stringContaining(
          `Independent verdict: ${verdict}.\nNative review summary`,
        ),
      });
      if (issueType) {
        const text = JSON.stringify(review.content);
        if (issueType === "SUGGESTION") {
          expect(text).toContain("None preserves OKAY");
          expect(text).toContain("re-review the changed version");
        } else {
          expect(text).toContain("Stop automatic re-review");
          expect(text).toContain("Do not re-ask rejected directions");
        }
      } else if (verdict === "OKAY") {
        expect(review.content[0]).not.toMatchObject({
          text: expect.stringContaining("OPSX next step:"),
        });
      } else {
        expect(review.content[0]).toMatchObject({
          text: expect.stringContaining(
            "- [BLOCKER] tasks.md: Missing acceptance test (confirmed)\n\nOPSX next step:",
          ),
        });
        expect(review.content[0]).toMatchObject({
          text: expect.stringContaining(
            "call `opsx_review_spec` with `kind=review` on the revised plan before ending this turn",
          ),
        });
        expect(review.content[0]).toMatchObject({
          text: expect.stringContaining(
            "`/opsx:flow implement` cannot start without a confirmed independent `OKAY` for the current plan revision",
          ),
        });
      }
      expect(
        projectRecords(project).readReview(changeId, revisionHash)?.verdict,
      ).toBe(verdict);
    } else {
      await expect(run).rejects.toThrow();
      expect(
        projectRecords(project).readReview(changeId, revisionHash),
      ).toBeUndefined();
    }
    expect(phases).toEqual(["reviewing", "finished"]);
  },
);

test("the production review tool renders scoped progress and publishes only the persisted verdict", async () => {
  files();
  const { revisionHash } = readPlanRevision(project, changeId);
  const { events, bus } = transport((request, reply, peer) => {
    const gap = request.agent === "opsx-gap-analysis";
    expect(request.artifacts).toBe(!gap);
    const update = {
      requestId: request.requestId,
      ownerRunId: request.ownerRunId,
      nodeId: request.nodeId,
      runId: "run-1",
      currentTool: "read",
      recentOutputLines: [
        "old",
        "a",
        "b",
        "c",
        "d",
        "\x1b[31mLatest reviewer output\x1b[0m",
      ],
    };
    peer.emit(updateEvent, {
      ...update,
      requestId: "foreign",
      currentTool: "foreign",
    });
    peer.emit(updateEvent, update);
    peer.emit(updateEvent, {
      ...update,
      runId: "sibling",
      currentTool: "sibling",
    });
    reply(
      request.agent === "opsx-gap-analysis"
        ? {
            result: {
              kind: "structured",
              value: { summary: "Advisory", findings: [] },
            },
          }
        : undefined,
    );
    peer.emit(updateEvent, { ...update, currentTool: "too late" });
  });
  const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
  registerNativePlanReviewTool(
    {
      events,
      registerTool: (tool) => {
        registerTool(
          tool as unknown as Parameters<ExtensionAPI["registerTool"]>[0],
        );
      },
    },
    {
      planning: () => ({
        changeId,
        project,
        mode: "plan",
        token: "fixture",
        assertCurrent: current,
      }),
    },
  );
  const tool = registerTool.mock.calls[0]?.[0];
  expect(tool?.name).toBe(OPSX_REVIEW_SPEC_TOOL);
  if (!tool) throw new Error("No production review tool");
  const event = vi.fn((value: unknown) => {
    expect(
      projectRecords(project).readReview(changeId, revisionHash)?.verdict,
    ).toBe("OKAY");
    expect(value).toMatchObject({
      version: 1,
      type: "review_verdict",
      change: changeId,
      verdict: "OKAY",
      revisionHash,
    });
  });
  events.on(OPSX_LIFECYCLE_CHANNEL, event);
  const ctx = {
    sessionManager: { getSessionId: () => "fixture", getBranch: () => [] },
  } as unknown as ExtensionToolContext;
  const progress = vi.fn<NonNullable<Parameters<typeof tool.execute>[3]>>();
  await tool.execute("gap", { kind: "gap" }, undefined, progress, ctx);
  expect(progress).not.toHaveBeenCalled();
  expect(event).not.toHaveBeenCalled();
  const result = await tool.execute(
    "review",
    { kind: "review" },
    undefined,
    progress,
    ctx,
  );
  expect(event).toHaveBeenCalledOnce();
  expect(bus.listenerCount(updateEvent)).toBe(0);
  expect(progress).toHaveBeenCalledTimes(2);
  expect(progress.mock.calls[0]?.[0].content[0]).toMatchObject({
    text: expect.stringContaining("Starting reviewer"),
  });
  expect(progress.mock.calls[0]?.[0].details).toMatchObject({
    progress: { recent: "" },
  });
  const latest = progress.mock.calls[1]![0];
  expect(tool.renderResult).toBeDefined();
  const theme = { fg: (_color: string, text: string) => text } as Parameters<
    NonNullable<typeof tool.renderResult>
  >[2];
  const renderContext = { isError: false } as Parameters<
    NonNullable<typeof tool.renderResult>
  >[3];
  const lines = (expanded: boolean) =>
    tool.renderResult!(
      latest,
      { isPartial: true, expanded },
      theme,
      renderContext,
    ).render(110);
  expect(lines(false)).toEqual([
    expect.stringMatching(/change-a · Running read · \d+s · \/subagents-fleet/),
  ]);
  expect(
    lines(true)
      .slice(1)
      .map((line) => line.trimEnd()),
  ).toEqual(["a", "b", "c", "d", "Latest reviewer output"]);
  expect(
    tool.renderResult!(
      result,
      { isPartial: false, expanded: false },
      theme,
      renderContext,
    )
      .render(110)
      .join("\n"),
  ).toContain("Independent verdict: OKAY.");
});

test.each(["ITERATE", "REJECT", "OKAY"] as const)(
  "delegation review sends the required item and records its native %s",
  async (verdict) => {
    files(); // No parsing gate, even when design.md has no orchestration heading.
    const { revisionHash } = readPlanRevision(project, changeId);
    const handle = vi.fn((req, reply) => {
      expect(req.task).toContain("Required review item");
      expect(req.task).toContain(
        "actual, actionable 委托编排, not an example or placeholder",
      );
      expect(req.task).toContain("mutable-resource conflict");
      expect(req.task).toContain("return ITERATE or REJECT");
      reply({
        result: {
          kind: "structured",
          value: {
            summary: "Native result",
            verdict,
            issues:
              verdict === "OKAY"
                ? []
                : [
                    {
                      type: "BLOCKER",
                      basis: "confirmed",
                      location: "tasks.md",
                      description: "Missing delegation plan",
                    },
                  ],
          },
        },
      });
    });
    const { events } = transport(handle);
    await expect(
      runNativePlanReview(events, {
        kind: "review",
        supervisor: { sessionId: "fixture" },
        project,
        changeId,
        agentPlanning: true,
        assertCurrent: current,
      }),
    ).resolves.toMatchObject({
      decision: { verdict, revisionHash, scope: "delegation" },
    });
    expect(handle).toHaveBeenCalledOnce();
    expect(
      projectRecords(project).readReview(changeId, revisionHash),
    ).toMatchObject({ verdict, scope: "delegation" });
  },
);

const ask = (
  message: string,
  overrides: Partial<
    Parameters<SupervisorResponderRegistrationRequest["respond"]>[0]
  > = {},
) => ({
  requestId: "ask-1",
  reason: "need_decision" as const,
  message,
  runId: "run-1",
  agent: "opsx-plan-review",
  childIndex: 0,
  signal: new AbortController().signal,
  ...overrides,
});

function fullReview(
  fixture: ReturnType<typeof transport>,
  options: Partial<Parameters<typeof runNativePlanReview>[1]> = {},
) {
  return runNativePlanReview(fixture.events, {
    kind: "review",
    project,
    changeId,
    assertCurrent: current,
    supervisor: { sessionId: "fixture" },
    ...options,
  });
}

test("the responder is registered before dispatch and survives multiple requests and foreign results", async () => {
  files();
  const { revisionHash } = readPlanRevision(project, changeId);
  const answer = vi.fn(async ({ submission }: { submission: string }) => ({
    kind: "reply" as const,
    message: submission,
  }));
  const dispatched = vi.fn();
  let query: Promise<void> | undefined;
  const fixture = transport((request, finish) => {
    dispatched();
    const { scope, respond } = fixture.registration()!;
    expect(scope).toEqual({
      sessionId: "fixture",
      requestId: request.requestId,
      ownerRunId: request.ownerRunId,
      nodeId: request.nodeId,
      agent: request.agent,
    });
    query = (async () => {
      await expect(
        respond(ask(`Is the submitted revision ${revisionHash} a Git ref?`)),
      ).resolves.toMatchObject({
        kind: "reply",
        message: expect.stringContaining("not a Git ref"),
      });
      expect(answer).toHaveBeenCalledTimes(1);
      finish({ runId: "replacement-run" });
      finish({ status: "running", result: undefined });
      await expect(
        respond(ask("Which files are in scope?", { requestId: "ask-2" })),
      ).resolves.toMatchObject({ kind: "reply" });
      expect(answer).toHaveBeenCalledTimes(2);
      expect(
        projectRecords(project).readReview(changeId, revisionHash),
      ).toBeUndefined();
      finish();
    })();
    void query.catch((error: Error) =>
      fixture.registration()?.onFailure?.(error),
    );
  });
  await expect(
    fullReview(fixture, {
      supervisor: {
        sessionId: "fixture",
        answer,
        confirmsReply: (reply) =>
          reply.requestId === "ask-1" || reply.requestId === "ask-2",
      },
    }),
  ).resolves.toMatchObject({
    decision: { verdict: "OKAY", source: { runId: "run-1" } },
  });
  await query;
  expect(dispatched).toHaveBeenCalledOnce();
  expect(fixture.dispose).toHaveBeenCalledOnce();
  expect(fixture.bus.listenerCount(responseEvent)).toBe(0);
  await expect(
    fixture.registration()!.respond(ask("late question")),
  ).resolves.toMatchObject({ kind: "error" });
  expect(answer).toHaveBeenCalledTimes(2);
});

test("refuses full review before dispatch when no peer acknowledges responder registration", async () => {
  files();
  const dispatch = vi.fn();
  const fixture = transport(dispatch, false);
  await expect(fullReview(fixture)).rejects.toThrow(
    /supervisor responder event registration/i,
  );
  expect(dispatch).not.toHaveBeenCalled();
  expect(fixture.bus.listenerCount(responseEvent)).toBe(0);
});

test.each([
  "unresolved",
  "invalid interview",
  "changed version",
  "changed context",
  "expired ask",
  "delivery failure",
] as const)(
  "does not save a verdict after %s during supervision",
  async (fault) => {
    const dir = files();
    const { revisionHash } = readPlanRevision(project, changeId);
    let currentContext = true;
    const answer = vi.fn(async () => {
      if (fault === "unresolved")
        return {
          kind: "unresolved" as const,
          reason: "A new retention decision is needed.",
        };
      if (fault === "changed version")
        fs.appendFileSync(path.join(dir, "design.md"), "Updated scope");
      if (fault === "changed context") currentContext = false;
      return {
        kind: "reply" as const,
        message: "The checked-in plan is the submitted version.",
      };
    });
    const records = projectRecords(project);
    const previous = {
      changeId,
      revisionHash,
      verdict: "OKAY" as const,
      source: {
        requestId: "prior-request",
        ownerRunId: "prior-owner",
        nodeId: "prior-node",
        runId: "prior-run",
      },
    };
    records.writeReview(previous);
    const cancellations = vi.fn();
    let question: Promise<void> | undefined;
    const fixture = transport((_request, finish, bus) => {
      bus.once(cancelEvent, () => {
        cancellations();
        finish();
      });
      const registration = fixture.registration()!;
      question = (async () => {
        const outcome = await registration.respond(
          ask("What should the review use?", {
            ...(fault === "invalid interview"
              ? { reason: "interview_request" as const }
              : {}),
            ...(fault === "expired ask" ? { deadlineAt: Date.now() - 1 } : {}),
          }),
        );
        if (fault === "delivery failure") {
          expect(outcome.kind).toBe("reply");
          registration.onFailure?.(new Error("delivery_failed"));
          return;
        }
        if (outcome.kind !== "error")
          throw new Error("Expected the answer to be refused.");
        registration.onFailure?.(new Error(outcome.message));
      })();
      void question.catch((error: Error) => registration.onFailure?.(error));
    });
    const expected = {
      unresolved: /new retention decision/,
      "invalid interview": /JSON object/,
      "changed version": /Plan changed/,
      "changed context": /context changed/,
      "expired ask": /expired/,
      "delivery failure": /delivery_failed/,
    }[fault];
    await expect(
      fullReview(fixture, {
        supervisor: { sessionId: "fixture", answer },
        assertCurrent() {
          if (!currentContext) throw new Error("Planning context changed.");
        },
      }),
    ).rejects.toThrow(expected);
    await question;
    expect(answer).toHaveBeenCalledTimes(fault === "expired ask" ? 0 : 1);
    expect(cancellations).toHaveBeenCalledOnce();
    expect(fixture.dispose).toHaveBeenCalledOnce();
    expect(fixture.bus.listenerCount(responseEvent)).toBe(0);
    expect(records.readReview(changeId, revisionHash)).toEqual(previous);
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setProjectReviewTimeout(seconds: number) {
  fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(project, ".pi", "pi-openspec-x.json"),
    JSON.stringify({ planReviewTimeoutSeconds: seconds }),
  );
}

test.each([
  {
    scenario: "default native timeout",
    kind: "review",
    seconds: undefined,
    executionMs: 600_000,
    waitMs: 615_000,
  },
  {
    scenario: "matched verdict in grace period",
    kind: "review",
    seconds: 25,
    executionMs: 25_000,
    waitMs: 40_000,
  },
  {
    scenario: "missing native terminal",
    kind: "review",
    seconds: 25,
    executionMs: 25_000,
    waitMs: 40_000,
  },
  {
    scenario: "unchanged gap",
    kind: "gap",
    seconds: 25,
    executionMs: 239_000,
    waitMs: 240_000,
  },
] as const)(
  "honors the two deadlines: $scenario",
  async ({ scenario, kind, seconds, executionMs, waitMs }) => {
    files();
    vi.stubEnv("PI_CODING_AGENT_DIR", project);
    if (seconds !== undefined) setProjectReviewTimeout(seconds);
    const dispatch = deferred<{
      request: SubagentDelegationRequest;
      reply: (overrides?: object) => void;
    }>();
    const handle = vi.fn((request, reply) =>
      dispatch.resolve({ request, reply }),
    );
    const { events, bus, dispose } = transport(handle);
    const cancel = vi.fn();
    bus.on(cancelEvent, cancel);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = runNativePlanReview(events, {
        kind,
        supervisor: kind === "review" ? { sessionId: "fixture" } : undefined,
        project,
        changeId,
        assertCurrent: current,
      });
      const outcome = result.then(
        (value) => ({ value }),
        (error: Error) => ({ error: error.message }),
      );
      const { request, reply } = await dispatch.promise;
      expect(request.timeoutMs).toBe(executionMs);
      // Changes after dispatch cannot extend this attempt's parent deadline.
      setProjectReviewTimeout(900);
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(cancel).not.toHaveBeenCalled();
      reply({ requestId: "foreign-request" });
      if (scenario === "default native timeout") {
        reply({ status: "timed_out" });
        expect(await outcome).toEqual({
          error: "Native plan review timed out without a verdict.",
        });
        expect(cancel).not.toHaveBeenCalled();
      } else if (scenario === "matched verdict in grace period") {
        reply();
        expect(await outcome).toMatchObject({
          value: { decision: { verdict: "OKAY" } },
        });
        expect(cancel).not.toHaveBeenCalled();
      } else {
        await vi.advanceTimersByTimeAsync(1);
        expect(cancel).toHaveBeenCalledExactlyOnceWith({
          requestId: request.requestId,
          ownerRunId: request.ownerRunId,
          nodeId: request.nodeId,
        });
        reply(); // A late OKAY must not be used.
        expect(await outcome).toEqual({
          error: "Native plan review did not return a terminal result.",
        });
      }
      expect(handle).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledTimes(kind === "review" ? 1 : 0);
      expect(bus.listenerCount(responseEvent)).toBe(0);
      expect(projectRecords(project).readAdvisory(changeId)).toBeUndefined();
      expect(
        projectRecords(project).readReview(
          changeId,
          readPlanRevision(project, changeId).revisionHash,
        )?.verdict,
      ).toBe(
        scenario === "matched verdict in grace period" ? "OKAY" : undefined,
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  },
);

test.each(["abort", "deadline"])(
  "%s dismisses an open question and discards the late answer",
  async (end) => {
    files();
    setProjectReviewTimeout(10);
    const dispatched = vi.fn();
    const cancel = vi.fn();
    const userStarted = deferred<AbortSignal>();
    const userAnswer = deferred<string>();
    const controller = new AbortController();
    let response:
      | ReturnType<SupervisorResponderRegistrationRequest["respond"]>
      | undefined;
    const fixture = transport((_request, finish, bus) => {
      dispatched();
      bus.once(cancelEvent, () => {
        cancel();
        finish();
      });
      response = fixture
        .registration()!
        .respond(ask("Choose the retention policy."));
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = fullReview(fixture, {
        signal: controller.signal,
        supervisor: {
          sessionId: "fixture",
          answer: async ({ signal }) => {
            userStarted.resolve(signal);
            return { kind: "reply", message: await userAnswer.promise };
          },
        },
      });
      const rejected = expect(result).rejects.toThrow(
        end === "abort" ? /cancelled/ : /did not return a terminal/,
      );
      const questionSignal = await userStarted.promise;
      if (end === "abort") controller.abort();
      else await vi.advanceTimersByTimeAsync(25_000);
      await rejected;
      expect(questionSignal.aborted).toBe(true);
      userAnswer.resolve("late answer");
      await expect(response).resolves.toMatchObject({ kind: "error" });
      expect(dispatched).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(fixture.dispose).toHaveBeenCalledOnce();
      expect(fixture.bus.listenerCount(responseEvent)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["answer pending", "answer not delivered"])(
  "rejects a successful terminal before failure notification when %s",
  async (stage) => {
    files();
    const { revisionHash } = readPlanRevision(project, changeId);
    const cancellations = vi.fn();
    const answer = deferred<string>();
    let late:
      | ReturnType<SupervisorResponderRegistrationRequest["respond"]>
      | undefined;
    const fixture = transport((_request, finish, bus) => {
      bus.on(cancelEvent, cancellations);
      const registration = fixture.registration()!;
      late = registration.respond(
        ask("Which retention period should be used?"),
      );
      const emit = () => {
        finish();
        registration.onFailure?.(new Error("delivery_failed"));
      };
      if (stage === "answer pending") emit();
      else void Promise.resolve(late).then(emit);
    });
    const result = fullReview(fixture, {
      supervisor: {
        sessionId: "fixture",
        answer: async () => ({
          kind: "reply",
          message:
            stage === "answer pending" ? await answer.promise : "30 days",
        }),
        confirmsReply: () => false,
      },
    });
    await expect(result).rejects.toThrow(
      /before its supervisor reply was confirmed delivered/,
    );
    answer.resolve("late answer");
    await late;
    expect(cancellations).toHaveBeenCalledOnce();
    expect(fixture.dispose).toHaveBeenCalledOnce();
    expect(
      projectRecords(project).readReview(changeId, revisionHash),
    ).toBeUndefined();
  },
);

test.each([
  ["off", "absolute"],
  ["fork-only", "absolute"],
  ["off", "tilde"],
  ["fork-only", "tilde"],
])(
  "honors %s startup configuration via %s agent directory without blocking gap analysis",
  async (mode, agentDirectory) => {
    files();
    const agentDir = path.join(project, "agent");
    const configDir = path.join(agentDir, "extensions", "subagent");
    fs.mkdirSync(configDir, { recursive: true });
    const configFile = path.join(configDir, "config.json");
    fs.writeFileSync(configFile, JSON.stringify({ intercomBridge: { mode } }));
    vi.stubEnv("HOME", project);
    vi.stubEnv(
      "PI_CODING_AGENT_DIR",
      agentDirectory === "tilde" ? "~/agent" : agentDir,
    );
    try {
      const launched: string[] = [];
      const fixture = transport((request, reply) => {
        launched.push(request.agent);
        reply({
          result: {
            kind: "structured",
            value: { summary: "Gap", findings: [] },
          },
        });
      });
      const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
      registerNativePlanReviewTool(
        {
          events: fixture.events,
          registerTool: (tool) =>
            registerTool(
              tool as unknown as Parameters<ExtensionAPI["registerTool"]>[0],
            ),
        },
        {
          planning: () => ({
            changeId,
            project,
            mode: "plan",
            token: "fixture",
            assertCurrent: current,
          }),
        },
      );
      const tool = registerTool.mock.calls[0]![0];
      const ctx = {
        sessionManager: { getSessionId: () => "fixture", getBranch: () => [] },
      } as unknown as ExtensionToolContext;
      const review = () =>
        tool.execute("review", { kind: "review" }, undefined, undefined, ctx);
      await expect(review()).rejects.toThrow(/set it to always.*reload Pi/);
      fs.writeFileSync(
        configFile,
        JSON.stringify({ intercomBridge: { mode: "always" } }),
      );
      await expect(review()).rejects.toThrow(/reload Pi/);
      await tool.execute("gap", { kind: "gap" }, undefined, undefined, ctx);
      expect(launched).toEqual(["opsx-gap-analysis"]);
      expect(fixture.registration()).toBeUndefined();
      expect(
        projectRecords(project).readReview(
          changeId,
          readPlanRevision(project, changeId).revisionHash,
        ),
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test.each([false, true])(
  "passes fixed review scope to the side session (delegation: %s)",
  async (agentPlanning) => {
    const dir = files();
    fs.writeFileSync(
      path.join(dir, "unsubmitted.md"),
      "not part of the digest",
    );
    const { revisionHash } = readPlanRevision(project, changeId);
    const answer = vi.fn(async ({ submission }: { submission: string }) => {
      expect(submission).toContain(revisionHash);
      expect(submission).toContain("not a Git ref");
      expect(submission).toContain("complete plan review");
      expect(submission).toContain(
        agentPlanning
          ? "includes delegation orchestration"
          : "scope is the standard plan",
      );
      expect(submission).toContain(
        JSON.stringify([
          "design.md",
          "proposal.md",
          "requirements.md",
          "specs/fixture.md",
          "tasks.md",
        ]),
      );
      expect(submission).not.toContain("unsubmitted.md");
      return {
        kind: "reply" as const,
        message: "The submission is a content digest.",
      };
    });
    let question: Promise<unknown> | undefined;
    const fixture = transport((_request, finish) => {
      const registration = fixture.registration()!;
      const response = Promise.resolve(
        registration.respond(ask("Which material was submitted?")),
      ).then((reply) => {
        if (reply.kind !== "reply") throw new Error(reply.message);
        finish();
      });
      question = response;
      void response.catch((error: Error) => registration.onFailure?.(error));
    });
    const result = await fullReview(fixture, {
      agentPlanning,
      supervisor: { sessionId: "fixture", answer, confirmsReply: () => true },
    });
    await question;
    expect(result.decision?.scope).toBe(
      agentPlanning ? "delegation" : undefined,
    );
    expect(answer).toHaveBeenCalledOnce();
  },
);

test("does not start an answer session for a question-free review", async () => {
  files();
  const answer = vi.fn();
  await fullReview(
    transport((_request, finish) => finish()),
    { supervisor: { sessionId: "fixture", answer } },
  );
  expect(answer).not.toHaveBeenCalled();
});

test.each(["gap", "review"] as const)(
  "forwards only correlated %s terminal usage to the tool result",
  async (kind) => {
    files();
    const usage = {
      input: 11,
      output: 12,
      cacheRead: 13,
      cacheWrite: 14,
      cost: 0.42,
      turns: 2,
    };
    const { events } = transport((request, reply) => {
      const result =
        kind === "gap"
          ? { kind: "structured", value: { summary: "Gap", findings: [] } }
          : approved;
      reply({ requestId: "foreign", usage: { ...usage, input: 999 }, result });
      reply({ ownerRunId: "foreign", usage: { ...usage, input: 999 }, result });
      reply({ nodeId: "foreign", usage: { ...usage, input: 999 }, result });
      reply({ usage, result });
      reply({ usage: { ...usage, input: 999 }, result });
    });
    const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
    registerNativePlanReviewTool(
      {
        events,
        registerTool: (tool) =>
          registerTool(
            tool as unknown as Parameters<ExtensionAPI["registerTool"]>[0],
          ),
      },
      {
        planning: () => ({
          changeId,
          project,
          mode: "plan",
          token: "fixture",
          assertCurrent: current,
        }),
      },
    );
    const tool = registerTool.mock.calls[0]![0];
    const ctx = {
      sessionManager: { getSessionId: () => "fixture", getBranch: () => [] },
    } as unknown as ExtensionToolContext;
    const progress = vi.fn();
    const result = await tool.execute(
      "call",
      { kind },
      undefined,
      progress,
      ctx,
    );
    expect(result.usage).toEqual({
      input: 11,
      output: 12,
      cacheRead: 13,
      cacheWrite: 14,
      totalTokens: 50,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.42 },
    });
    for (const [partial] of progress.mock.calls)
      expect(partial).not.toHaveProperty("usage");
  },
);

test.each([
  undefined,
  {},
  { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: -1 },
  { input: NaN, output: 2, cacheRead: 3, cacheWrite: 4, cost: 1 },
])(
  "omits invalid or missing usage without invalidating the verdict",
  async (usage) => {
    files();
    const { events } = transport((_request, reply) => reply({ usage }));
    const result = await runNativePlanReview(events, {
      kind: "review",
      supervisor: { sessionId: "fixture" },
      project,
      changeId,
      assertCurrent: current,
    });
    expect(result.usage).toBeUndefined();
    expect(result.decision?.verdict).toBe("OKAY");
  },
);
test.each(["SUGGESTION", "OVERREACH", "DECISION", "BLOCKER"])(
  "按类型判断通过：%s",
  async (type) => {
    files();
    const issue = {
      type,
      basis: "用户要求失败报错",
      location: "design.md",
      description: "新增重试队列",
    };
    const { events } = transport((_request, reply) =>
      reply({
        result: {
          kind: "structured",
          value: { summary: "审查", issues: [issue], verdict: "OKAY" },
        },
      }),
    );
    const review = runNativePlanReview(events, {
      assertCurrent() {},
      kind: "review",
      supervisor: { sessionId: "fixture" },
      project,
      changeId,
    });
    if (type === "SUGGESTION")
      await expect(review).resolves.toMatchObject({
        result: { verdict: "OKAY", issues: [issue] },
      });
    else await expect(review).rejects.toThrow(/blockers/);
  },
);

test("fork excludes the whole outstanding tool group, including parallel results", () => {
  const branch = [
    {
      type: "message",
      id: "fact",
      message: { role: "user", content: "prior decision" },
    },
    {
      type: "message",
      id: "pending",
      parentId: "fact",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "parallel" },
          { type: "toolCall", id: "review" },
        ],
      },
    },
    {
      type: "message",
      id: "partial",
      parentId: "pending",
      message: { role: "toolResult", toolCallId: "parallel" },
    },
  ] as Parameters<typeof reviewForkPoint>[0];
  expect(reviewForkPoint(branch, "review")).toBe("fact");
  expect(reviewForkPoint(branch, "other")).toBeUndefined();
});

test("review forks are ephemeral and isolated across rounds", () => {
  const parent = SessionManager.inMemory(project);
  const leaf = parent.appendMessage({
    role: "user",
    content: "confirmed",
    timestamp: 1,
  });
  const later = parent.appendMessage({
    role: "user",
    content: "after",
    timestamp: 2,
  });
  const first = forkReviewBranch(parent, leaf);
  const answer = first.appendMessage({
    role: "user",
    content: "round one",
    timestamp: 3,
  });
  const next = forkReviewBranch(parent, leaf);
  expect(new Set([parent, first, next].map((m) => m.getSessionId())).size).toBe(
    3,
  );
  expect(parent.getLeafId()).toBe(later);
  expect(parent.getEntry(answer)).toBeUndefined();
  expect(next.getEntry(answer)).toBeUndefined();
  expect(next.getEntry(later)).toBeUndefined();
  expect(next.getLeafId()).toBe(leaf);
  expect(next.getSessionFile()).toBeUndefined();
  expect(() => forkReviewBranch(parent, "missing")).toThrow(/fork boundary/);
});

test.each([
  "{}",
  "false",
  '{"kind":"reply","message":" "}',
  '{"kind":"unresolved","reason":""}',
  '{"kind":"reply","message":"ok","extra":true}',
  '```json\n{"kind":"reply","message":"ok"}\n```',
  '{"kind":"reply","message":"ok"} {}',
])("reject invalid supervisor answer: %s", (text) => {
  expect(() => decodeReviewReply(text)).toThrow(/JSON/);
});

test("project the wire system and ordered tools, not parent credentials or transport state", () => {
  const system = { role: "system", content: "forced parent instructions" };
  const tools = [{ name: "write" }, { name: "read" }];
  const prefix = providerPrefix({
    messages: [system, { role: "user", content: "not a header" }],
    tools,
    apiKey: "not forwarded",
    session_id: "parent",
  });
  const question = { role: "user", content: "question" };
  const branch = {
    messages: [{ role: "system", content: "rebuilt" }, question],
    tools: [],
    session_id: "branch",
  };
  expect(withProviderPrefix(branch, prefix)).toEqual({
    messages: [system, question],
    tools,
    session_id: "branch",
  });
  expect(branch.tools).toEqual([]);
  expect(
    withProviderPrefix(
      { instructions: "child", input: [question] },
      providerPrefix({ instructions: "parent", tools }),
    ),
  ).toEqual({ instructions: "parent", tools, input: [question] });
});

test("fork shares only enabled same-model affinity and respects explicit routing", () => {
  type Stream = Parameters<typeof withReviewAffinity>[0];
  const compat = {
    sendSessionAffinityHeaders: true,
    sessionAffinityFormat: "openai" as const,
  };
  const model = {
    api: "openai-completions",
    id: "m",
    provider: "p",
    compat,
  } as Parameters<Stream>[0];
  const parent = reviewAffinity(model)!;
  expect(parent).toEqual({ api: model.api, id: "m", provider: "p" });
  expect(
    reviewAffinity(model, { "X-Session-Affinity": "custom" }),
  ).toBeUndefined();
  expect(
    reviewAffinity({ ...model, headers: { "X-Session-Affinity": "custom" } }),
  ).toBeUndefined();
  const stream = vi.fn<Stream>();
  const fork = withReviewAffinity(stream, parent, "main", "fork");
  const context = normalizeContext({ messages: [] });
  const options = { sessionId: "fork", headers: { trace: "t" } };
  fork(model, context, options);
  expect(stream).toHaveBeenLastCalledWith(model, context, {
    sessionId: "fork",
    headers: { trace: "t", "x-session-affinity": "main" },
  });
  expect(options.headers).toEqual({ trace: "t" });
  for (const other of [
    { ...model, id: "other" },
    { ...model, provider: "other" },
    { ...model, compat: { sendSessionAffinityHeaders: false } },
    { ...model, compat: undefined },
    {
      ...model,
      compat: { ...compat, sessionAffinityFormat: "openrouter" as const },
    },
  ]) {
    fork(other, context, options);
    expect(stream.mock.lastCall?.[2]).toBe(options);
  }
  for (const custom of [
    { ...options, sessionId: "other" },
    { ...options, cacheRetention: "none" as const },
    { ...options, headers: { "X-Session-Affinity": null } },
  ]) {
    fork(model, context, custom);
    expect(stream.mock.lastCall?.[2]).toBe(custom);
  }
});

test.each([
  ["尾空格", " ", "valid"],
  ["尾换行", "\n", "valid"],
  ["缺记录", " ", "missing"],
  ["身份不符", " ", "foreign"],
  ["内部空白不同", " ", "internal"],
  ["投递记录多出空白", " ", "extra"],
] as const)(
  "核对截断到 8100 字节的查询答复：%s",
  async (_, suffix, delivery) => {
    files();
    const session = SessionManager.inMemory();
    const label = "[row] user: ";
    const text = "lookup ".padEnd(8099 - label.length, "x");
    const expected = label + text;
    const query = captureConversation([
      {
        id: "row",
        parentId: null,
        type: "message",
        timestamp: new Date(0).toISOString(),
        message: { role: "user", content: text + suffix + "cut", timestamp: 0 },
      },
    ]);
    const question = ask(PREFIX + JSON.stringify({ query: "lookup" }));
    const fixture = transport((_, finish) => {
      const responder = fixture.registration()!;
      void Promise.resolve(responder.respond(question))
        .then((outcome) => {
          if (outcome.kind !== "reply") throw new Error("missing reply");
          expect(outcome.message).toBe(expected + suffix);
          const message = outcome.message.trim();
          expect(message).toBe(expected);
          if (delivery !== "missing")
            session.appendCustomEntry("subagent_supervisor_reply", {
              ...question,
              runId: delivery === "foreign" ? "other" : question.runId,
              message:
                delivery === "internal"
                  ? message.replace("lookup ", "lookup  ")
                  : delivery === "extra"
                    ? message + " "
                    : message,
            });
          finish();
        })
        .catch((error) => responder.onFailure?.(error));
    });
    const result = fullReview(fixture, {
      supervisor: {
        sessionId: "fixture",
        query,
        confirmsReply: (reply) =>
          confirmsNativeReviewReply(session.getBranch(), reply),
      },
    });
    if (delivery !== "valid") {
      await expect(result).rejects.toThrow(
        "Native plan review ended before its supervisor reply was confirmed delivered; no verdict was recorded.",
      );
      expect(
        projectRecords(project).readReview(
          changeId,
          readPlanRevision(project, changeId).revisionHash,
        ),
      ).toBeUndefined();
      return;
    }
    await expect(result).resolves.toMatchObject({
      decision: { verdict: "OKAY" },
    });
  },
);
