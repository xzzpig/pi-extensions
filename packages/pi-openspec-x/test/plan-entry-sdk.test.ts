import { loadVersionedSandboxService } from "../src/dependencies.ts";
import { buildSandboxProfiles } from "../src/sandbox-profiles.ts";
import { KEEP_WORKTREE } from "../src/project-flow-rollback.ts";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { shouldDeferGoalAutoContinue } from "../../pi-goal-x/extensions/goal-auto-continue-gate.ts";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type JsonObject,
} from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { registerProjectFlowCancel } from "../src/project-flow-cancel.ts";
import { ROLLBACK_WORKTREE } from "../src/project-flow-rollback.ts";
import { registerCancelSubagentInventory } from "../src/cancel-subagent-inventory.ts";
import { registerPlanEntry } from "../src/plan-entry.ts";
import { registerNativePlanReviewTool } from "../src/plan-review-tool.ts";
import { registerSupervisorResponderEventListener } from "../../pi-subagents/src/intercom/fork-supervisor-routing.ts";
import {
  SUBAGENT_DELEGATION_REQUEST_EVENT,
  SUBAGENT_DELEGATION_RESPONSE_EVENT,
  type SubagentDelegationRequest,
} from "@xzzpig/pi-subagents/delegation";

import { createGoalCore } from "../../pi-goal-x/extensions/goal-state.ts";
import { registerGoalEvents } from "../../pi-goal-x/extensions/goal-events.ts";
import { registerGoalCommands } from "../../pi-goal-x/extensions/goal-commands.ts";
import { registerGoalWorkflowGuard } from "../../pi-goal-x/extensions/goal-workflow-guard.ts";
import {
  GOAL_WORKFLOW_BEFORE_RESUME_EVENT,
  type GoalWorkflowResumeEvent,
} from "../../pi-goal-x/extensions/goal-workflow-resume.ts";
import {
  setGoalAuditorOverride,
  clearGoalAuditorOverride,
  getGoalAuditorOverride,
} from "../../pi-goal-x/extensions/goal-auditor-override.ts";
import {
  loadGoalWorkflowPeerFacet,
  probeGoalXDependency,
  readGoalWorkflowService,
} from "../src/dependencies.ts";
import { changeBaselinePath } from "../../pi-goal-x/extensions/goal-change-baseline.ts";
import { parseGoalFile } from "../../pi-goal-x/extensions/storage/goal-files.ts";
import { prepareImplementation } from "../src/implementation-admission.ts";
import { registerImplementationEntry } from "../src/implementation-entry.ts";
import { registerFlowCommand } from "../src/flow-command.ts";
import { registerFlowExplore } from "../src/flow-explore.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import { projectRecords } from "../src/project-records.ts";
import { registerFlowChangeSelection } from "../src/flow-change-selection.ts";
import {
  createCurrentChangeReader,
  createProjectFlowStatus,
} from "../src/project-flow-status.ts";

function launchObjective(messages: unknown[]): string {
  for (const value of messages) {
    const message = value as { content?: string | { text?: string }[] };
    const text = Array.isArray(message.content)
      ? message.content.map(({ text }) => text ?? "").join("\n")
      : message.content;
    const line = text
      ?.split("\n")
      .find((row) => row.startsWith('{"objective":'));
    if (line) return JSON.parse(line).objective;
  }
  throw new Error(
    "Committed implementation instructions not visible to provider.",
  );
}

const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(
  /* @vite-ignore */ process.env.OPSX_TEST_SDK_ENTRY ??
    "@earendil-works/pi-coding-agent"
);

test.each([
  "idle",
  "busy",
  "off",
  "replaced",
  "lost-role-write",
  "agent-plan",
  "agent-roundtrip",
  "cold-plan-busy",
  "cold-plan-busy-direct",
  "supplement-idle",
  "supplement-no-credentials",
  "cold-plan-no-credentials",
  "cold-plan-auth-failure-followup",
  "supplement-auth-failure-followup",
  "cold-plan-route-auth-failure-followup",
  "supplement-route-auth-failure-followup",
  "cold-plan-route-auth-failure",
  "ordinary-plan-route-auth-failure",
  "supplement-route-auth-failure",
  "supplement-compacting",
  "supplement-early-compact",
  "cold-plan-early-compact",
  "supplement-during-start",
  "supplement-busy",
  "supplement-running",
  "supplement-starting-duplicate",
  "cold-plan-host-settlement",
  "supplement-host-settlement",
  "supplement-reviewed",
  "cold-plan-reviewed",
  "refreshed-policy",
] as const)(
  "lean plan admission before the SDK provider (%s)",
  async (scenario) => {
    const cwd = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "lean-plan-sdk-")),
    );
    try {
      const coldDirect = scenario === "cold-plan-busy-direct";
      const coldBusy = scenario === "cold-plan-busy" || coldDirect;
      const routeAuthFailure = scenario.includes("-route-auth-failure");
      let routeToMissingCredentials = false;
      const routeRequests: Array<{ profile: string; hasDelegation: boolean }> =
        [];
      const authFailureFollowUp = scenario.endsWith("-auth-failure-followup");
      const coldNoCredentials =
        scenario === "cold-plan-no-credentials" ||
        (authFailureFollowUp && scenario.startsWith("cold-plan-"));
      const credentialFault =
        !routeAuthFailure &&
        (coldNoCredentials ||
          scenario === "supplement-no-credentials" ||
          authFailureFollowUp);
      const ordinaryFollowUp =
        "Ordinary Pi follow-up queued before the authentication error.";
      let restoredAtAgentEnd = false;
      let sawOrdinaryFollowUp = false;
      const coldEarlyCompact = scenario === "cold-plan-early-compact";
      const earlyCompact =
        coldEarlyCompact || scenario === "supplement-early-compact";
      const compacting = earlyCompact || scenario === "supplement-compacting";
      const coldSettlement = scenario === "cold-plan-host-settlement";
      const settlement =
        coldSettlement || scenario === "supplement-host-settlement";
      const holdDelegation =
        scenario === "supplement-starting-duplicate" || authFailureFollowUp;
      const duringStart = scenario === "supplement-during-start";
      let compactionStarted!: () => void, finishCompaction!: () => void;
      const compactStarted = new Promise<void>((resolve) => {
        compactionStarted = resolve;
      });
      const compactRelease = new Promise<void>((resolve) => {
        finishCompaction = resolve;
      });
      const agentDir = path.join(cwd, "agent");
      fs.mkdirSync(agentDir);
      const manager = sdk.SessionManager.create(
        cwd,
        path.join(cwd, "sessions"),
      );
      const runtime = await sdk.ModelRuntime.create({
        refreshOnCreate: false,
        allowModelNetwork: false,
        authPath: path.join(agentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: path.join(agentDir, "cache.json"),
      });
      let profile = "operator",
        generation = 1,
        calls = 0,
        policyChangedCalls = 0;
      const selectedProfiles: Array<string | undefined> = [];
      let droppedRoleWrites = 0;
      let implementationActive = false;
      const startResults: boolean[] = [];
      const notices: string[] = [];
      const observations: string[] = [];
      let isolation = scenario !== "off";
      let reviewRequested = false;
      let reviewDispatches = 0;
      let beforeVerdict = () => {};
      const dispatchedInputs: string[] = [];
      const inputs: string[] = [];
      const agentCommand = "/opsx:flow plan --agent change-a";
      let inputStarted!: () => void, releaseInput!: () => void;
      const inputEntered = new Promise<void>((resolve) => {
        inputStarted = resolve;
      });
      const inputReleased = new Promise<void>((resolve) => {
        releaseInput = resolve;
      });
      let delegationStarts = 0;
      let started!: () => void, done!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const finishFirst = new Promise<void>((resolve) => {
        done = resolve;
      });
      const localModel = {
        id: "local",
        name: "Local fixture",
        reasoning: false,
        api: "lean-plan",
        input: ["text" as const],
        output: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 64000,
        maxTokens: 512,
      };
      runtime.registerProvider("lean-plan", {
        api: "lean-plan",
        ...(credentialFault ? {} : { apiKey: "local-only" }),
        baseUrl: "http://127.0.0.1:1/not-used",
        models: [localModel],
        streamSimple(
          model: { api: string; provider: string; id: string },
          context: { messages: unknown[] },
        ) {
          calls++;
          inputs.push(JSON.stringify(context.messages));
          const firstBusyTurn =
            (scenario === "busy" || coldBusy) && calls === 1;
          const directTurn = coldDirect && calls === 2;
          if (
            authFailureFollowUp &&
            JSON.stringify(context.messages).includes(ordinaryFollowUp)
          )
            sawOrdinaryFollowUp = true;
          if (routeAuthFailure || credentialFault)
            routeRequests.push({
              profile,
              hasDelegation: JSON.stringify(context.messages).includes(
                "## 委托编排",
              ),
            });
          if (directTurn) {
            expect(profile).toBe("operator");
            expect(JSON.stringify(context.messages)).toContain(
              "Direct control.",
            );
          }
          const busyBeforeSupplement =
            (scenario === "supplement-busy" ||
              scenario === "supplement-running") &&
            calls === 2;
          if (
            scenario === "agent-plan" ||
            (!routeAuthFailure &&
              !credentialFault &&
              scenario.startsWith("supplement-") &&
              JSON.stringify(context.messages).includes("OPSX PLAN SUPPLEMENT"))
          ) {
            expect(JSON.stringify(context.messages)).toContain("## 委托编排");
            expect(inputs.at(-1)).toContain("resolvedOutputPath");
            if (scenario === "agent-plan" || scenario === "supplement-idle") {
              const request = inputs.at(-1);
              expect(request).toContain("For non-delegation planning only");
              expect(request).toContain(
                "if it changed or lacks a confirmed OKAY covering delegation",
              );
              expect(request).not.toContain(
                "When all artifacts are complete call it with kind=review.",
              );
            }
            if (scenario === "supplement-idle")
              expect(inputs.at(-1)).toContain(
                "apply these steps only to design",
              );
          }
          if (
            !routeAuthFailure &&
            !firstBusyTurn &&
            !directTurn &&
            !(coldSettlement && calls === 1) &&
            scenario !== "refreshed-policy"
          ) {
            expect(profile).toBe("opsx-planner");
            expect(JSON.stringify(context.messages)).toContain(
              "opsx_review_spec",
            );
            expect(
              manager
                .getBranch()
                .filter(
                  (row) =>
                    row.type === "custom" &&
                    row.customType === "pi-openspec-x/flow-event",
                ),
            ).toHaveLength(0);
            policyChangedCalls++;
          }
          const tool: AssistantMessage["content"][number] | undefined =
            scenario === "agent-roundtrip" && calls % 3 !== 0
              ? {
                  type: "toolCall" as const,
                  id: "probe-" + calls,
                  name: "read",
                  arguments: { path: "probe.txt" },
                }
              : reviewRequested
                ? {
                    type: "toolCall" as const,
                    id: `review-${calls}`,
                    name: "opsx_review_spec",
                    arguments: { kind: "review" },
                  }
                : undefined;
          reviewRequested = false;
          const message: AssistantMessage = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            content: tool
              ? [tool]
              : [{ type: "text", text: "Fixture response." }],
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            stopReason: tool ? "toolUse" : "stop",
            timestamp: Date.now(),
          };
          const stream = createAssistantMessageEventStream();
          void (async () => {
            stream.push({ type: "start", partial: message });
            if (
              firstBusyTurn ||
              busyBeforeSupplement ||
              (scenario === "agent-roundtrip" && calls === 1)
            ) {
              started();
              await finishFirst;
            }
            stream.push({
              type: "done",
              reason: tool ? "toolUse" : "stop",
              message,
            });
            stream.end(message);
          })();
          return stream;
        },
      });
      if (credentialFault && !coldNoCredentials)
        await runtime.setRuntimeApiKey("lean-plan", "local-only");
      const errors: string[] = [],
        admitted: string[] = [];
      const loader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [
          ...(earlyCompact
            ? [
                (
                  pi: import("@earendil-works/pi-coding-agent").ExtensionAPI,
                ) => {
                  pi.on("session_before_compact", async () => {
                    compactionStarted();
                    await compactRelease;
                    return { cancel: true };
                  });
                },
              ]
            : []),
          (pi) => {
            if (scenario === "lost-role-write") {
              const appendEntry = pi.appendEntry.bind(pi);
              pi.appendEntry = (type, data) => {
                if (
                  type === "active_agent" &&
                  data &&
                  typeof data === "object" &&
                  "name" in data &&
                  data.name === "opsx-planner"
                ) {
                  droppedRoleWrites++;
                  return;
                }
                appendEntry(type, data);
              };
            }
            pi.events.on("pi-openspec-x:lifecycle:v1", (event) => {
              admitted.push(JSON.stringify(event));
            });
            const plan = registerPlanEntry(pi, {
              implementationActive: () => implementationActive,
              service: async (sessionId) => {
                if (scenario === "replaced") manager.resetLeaf();
                return {
                  getProfile: () => profile,
                  listProfiles: () => ["operator", "opsx-planner"],
                  async setProfile(name) {
                    selectedProfiles.push(name);
                    profile = name ?? "operator";
                    generation++;
                    return { ok: true };
                  },
                  getPolicySnapshot: () => ({
                    version: 1,
                    sessionId,
                    generation,
                    selectedProfile: profile,
                    initialized: isolation,
                    filesystemEnforced: isolation,
                    writeBoundary: {
                      allowWrite: ["openspec/**"],
                      denyWrite: [
                        path.join(
                          cwd,
                          "openspec/changes/change-a/requirements.md",
                        ),
                      ],
                    },
                  }),
                };
              },
            });
            if (compacting && !earlyCompact)
              pi.on("session_before_compact", async () => {
                compactionStarted();
                await compactRelease;
                return { cancel: true };
              });
            if (duringStart)
              pi.on("before_agent_start", async (event, ctx) => {
                if (
                  !("prompt" in event) ||
                  event.prompt !== "Hold before the core agent starts."
                )
                  return;
                expect(ctx.isIdle()).toBe(false);
                expect(ctx.signal).toBeUndefined();
                compactionStarted();
                await compactRelease;
              });
            let holdSettlement = settlement;
            pi.on("agent_settled", async () => {
              if (!holdSettlement) return;
              holdSettlement = false;
              inputStarted();
              await inputReleased;
            });
            registerNativePlanReviewTool(pi, plan);
            if (scenario === "refreshed-policy") {
              const dispose = registerSupervisorResponderEventListener(pi, () =>
                manager.getSessionId(),
              );
              pi.on("session_shutdown", dispose);
              pi.events.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (event) => {
                const request = event as SubagentDelegationRequest;
                const serial = ++reviewDispatches;
                beforeVerdict();
                pi.events.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
                  requestId: request.requestId,
                  ownerRunId: request.ownerRunId,
                  nodeId: request.nodeId,
                  runId: `review-run-${serial}`,
                  status: "completed",
                  exitCode: 0,
                  agent: request.agent,
                  result: {
                    kind: "structured",
                    value: { verdict: "OKAY", summary: "Checked.", issues: [] },
                  },
                });
              });
            }
            pi.on("input", (event) => {
              if (event.source === "extension")
                dispatchedInputs.push(event.text);
            });
            pi.on("before_agent_start", async (event) => {
              if (
                !("message" in event) ||
                event.message.customType !== "pi-openspec-x/delegation-start"
              )
                return;
              delegationStarts++;
              if (holdDelegation && delegationStarts === 1) {
                inputStarted();
                await inputReleased;
              }
            });
            if (authFailureFollowUp) {
              pi.on("agent_end", async (event) => {
                if (
                  restoredAtAgentEnd ||
                  !event.messages.some(
                    (message) =>
                      message.role === "assistant" &&
                      message.stopReason === "error" &&
                      /not configured|No API key|which has no credentials/i.test(
                        message.errorMessage ?? "",
                      ),
                  )
                )
                  return;
                restoredAtAgentEnd = true;
                if (routeAuthFailure) routeToMissingCredentials = false;
                else await runtime.setRuntimeApiKey("lean-plan", "local-only");
              });
            }
            registerFlowCommand(pi, {
              isActivePlan: (ctx, changeId) => {
                const observed = plan.observeActivity(ctx);
                return (
                  observed?.mode === "plan" && observed.changeId === changeId
                );
              },
              plan: async (id, ctx, agentPlanning, message) => {
                const result = await plan.start(
                  id,
                  ctx,
                  undefined,
                  agentPlanning,
                  undefined,
                  message,
                );
                startResults.push(result);
                return result;
              },
              implement: () => {
                throw new Error("Unexpected implementation");
              },
              status: createProjectFlowStatus(plan),
            });
            pi.registerCommand("fixture-plan", {
              description: "Exercise the lean entry",
              handler: async (args, ctx) => {
                if (args === "--conflicts") {
                  expect(() =>
                    plan.start("change-b", ctx, undefined, true),
                  ).toThrow("already active or pending");
                  implementationActive = true;
                  try {
                    expect(() =>
                      plan.start("change-a", ctx, undefined, true),
                    ).toThrow("policy or ownership changed");
                  } finally {
                    implementationActive = false;
                  }
                  return;
                }
                startResults.push(
                  await plan.start(
                    "change-a",
                    ctx,
                    args === "--direct"
                      ? {
                          mode: "direct",
                          assertReviewed() {},
                          instructions: () => "Direct control.",
                        }
                      : undefined,
                    args === "--agent",
                  ),
                );
              },
            });
          },
        ],
      });
      await loader.reload();
      const physical = runtime.getModel("lean-plan", "local");
      if (!physical) throw new Error("Local model was not registered");
      if (routeAuthFailure) {
        runtime.registerProvider("lean-no-credentials", {
          api: "lean-plan",
          baseUrl: "http://127.0.0.1:1/not-used",
          models: [localModel],
        });
        const missingCredentials = runtime.getModel(
          "lean-no-credentials",
          "local",
        );
        if (!missingCredentials) throw new Error("Missing auth fixture model");
        runtime.registerVirtualModel({
          provider: "lean-virtual",
          id: "router",
          name: "Fixture router",
          route: () => ({
            model: routeToMissingCredentials ? missingCredentials : physical,
            thinkingLevel: "off",
          }),
        });
      }
      const model = routeAuthFailure
        ? runtime.getModel("lean-virtual", "router")
        : physical;
      if (!model) throw new Error("Fixture model was not registered");
      const { session } = await sdk.createAgentSession({
        cwd,
        agentDir,
        modelRuntime: runtime,
        sessionManager: manager,
        resourceLoader: loader,
        model,
        tools:
          scenario === "agent-roundtrip"
            ? ["read"]
            : scenario === "refreshed-policy"
              ? ["opsx_review_spec"]
              : [],
        settingsManager: sdk.SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: {
            enabled: false,
            ...(compacting ? { keepRecentTokens: 64 } : {}),
          },
        }),
      });
      try {
        await session.bindExtensions({
          mode: "print",
          abortHandler: () => {
            void session.abort();
          },
          onError: (e) => errors.push(e.error),
        });
        if (scenario === "replaced") {
          // Refuse a queued startup whose original branch does not survive the switch.
          manager.appendCustomEntry("fixture:branch-prefix", {});
        }
        const runner = session.extensionRunner;
        runner.setUIContext(
          {
            ...runner.getUIContext(),
            notify(text, level) {
              if (level === "error") notices.push(text);
              if (level === "info") observations.push(text);
            },
          },
          "tui",
        );
        async function assertBusyRefusal(before: number) {
          expect(session.isIdle).toBe(false);
          const beforeInputs = [...dispatchedInputs];
          const beforeBranch = manager.getBranch();
          const beforeProfiles = [...selectedProfiles];
          const beforePending = session.pendingMessageCount;
          const beforeResults = [...startResults];
          for (let i = 0; i < 2; i++)
            await session.prompt(agentCommand + " -- BUSY_REJECTED");
          expect(notices.splice(0)).toEqual([
            expect.stringContaining(
              "Pi is busy. Wait for the current operation to finish",
            ),
            expect.stringContaining(
              "Pi is busy. Wait for the current operation to finish",
            ),
          ]);
          expect(calls).toBe(before);
          expect(dispatchedInputs).toEqual(beforeInputs);
          expect(manager.getBranch()).toEqual(beforeBranch);
          expect(startResults).toEqual(beforeResults);
          expect(selectedProfiles).toEqual(beforeProfiles);
          expect(session.pendingMessageCount).toBe(beforePending);
        }
        async function retryAfterCompaction(before: number) {
          // Seed enough history for the real manual compaction preflight.
          for (let i = 0; i < 3; i++)
            manager.appendMessage({
              role: "user",
              timestamp: Date.now(),
              content: "History ".repeat(128),
            });
          const compact = session.compact().catch((e: Error) => e.message);
          try {
            await Promise.race([
              compactStarted,
              compact.then((error) => {
                throw new Error(`Compaction never reached the hook: ${error}`);
              }),
            ]);
            await assertBusyRefusal(before);
          } finally {
            finishCompaction();
            await compact;
          }
          await session.prompt(agentCommand);
          await vi.waitFor(() => expect(calls).toBe(before + 1));
          expect(startResults.at(-1)).toBe(true);
        }
        if (coldEarlyCompact) {
          const directory = path.join(cwd, "openspec/changes/change-a");
          fs.mkdirSync(path.join(directory, "specs/test"), { recursive: true });
          for (const file of [
            "proposal.md",
            "requirements.md",
            "design.md",
            "tasks.md",
            "specs/test/spec.md",
          ])
            fs.writeFileSync(path.join(directory, file), "Existing plan\n");
          await retryAfterCompaction(0);
          await session.waitForIdle();
          expect(selectedProfiles).toEqual(["opsx-planner"]);
          expect(
            admitted.filter((line) => line.includes("plan_started")),
          ).toHaveLength(1);
          return;
        }
        if (routeAuthFailure && !authFailureFollowUp) {
          const ordinary = scenario === "ordinary-plan-route-auth-failure";
          fs.mkdirSync(path.join(cwd, "openspec/changes/change-a"), {
            recursive: true,
          });
          const warm = scenario.startsWith("supplement-");
          if (warm) {
            await session.prompt("/opsx:flow plan change-a");
            await vi.waitFor(() => expect(calls).toBe(1));
            await session.waitForIdle();
          }
          const before = calls;
          const originalProfile = warm ? "opsx-planner" : "operator";
          const originalGeneration = generation;
          const originalLifecycle = [...admitted];
          routeToMissingCredentials = true;
          await session.prompt(
            ordinary ? "/opsx:flow plan change-a" : agentCommand,
          );
          await vi.waitFor(() =>
            expect(
              manager
                .getBranch()
                .findLast(
                  (row) =>
                    row.type === "message" && row.message.role === "assistant",
                ),
            ).toMatchObject({ message: { stopReason: "error" } }),
          );
          await session.waitForIdle();
          expect(
            manager
              .getBranch()
              .findLast(
                (row) =>
                  row.type === "message" && row.message.role === "assistant",
              ),
          ).toMatchObject({
            message: {
              stopReason: "error",
              errorMessage: expect.stringContaining("which has no credentials"),
            },
          });
          expect(calls).toBe(before);
          expect(delegationStarts).toBe(ordinary ? 0 : 1);
          expect(session.pendingMessageCount).toBe(0);
          expect(profile).toBe(originalProfile);
          routeToMissingCredentials = false;
          await session.prompt(
            "An unrelated ordinary message, not a planning retry.",
          );
          await session.waitForIdle();
          expect(calls).toBe(before + 1);
          expect(routeRequests.at(-1)).toEqual({
            profile: originalProfile,
            hasDelegation: false,
          });
          expect(admitted).toEqual(originalLifecycle);
          expect(generation).toBe(originalGeneration);
          expect(delegationStarts).toBe(ordinary ? 0 : 1);
          expect(session.pendingMessageCount).toBe(0);
          if (ordinary) return;
          await session.prompt(agentCommand);
          await session.waitForIdle();
          expect(calls).toBe(before + 2);
          expect(routeRequests.at(-1)).toEqual({
            profile: "opsx-planner",
            hasDelegation: true,
          });
          expect(delegationStarts).toBe(2);
          expect(startResults.slice(-2)).toEqual([true, true]);
          expect(selectedProfiles).toEqual(["opsx-planner"]);
          expect(
            admitted.filter((line) => line.includes("plan_started")),
          ).toHaveLength(1);
          expect(session.pendingMessageCount).toBe(0);
          expect(errors).toEqual([]);
          return;
        }
        if (authFailureFollowUp) {
          fs.mkdirSync(path.join(cwd, "openspec/changes/change-a"), {
            recursive: true,
          });
          if (!coldNoCredentials) {
            await session.prompt("/opsx:flow plan change-a");
            await vi.waitFor(() => expect(calls).toBe(1));
            await session.waitForIdle();
            if (!routeAuthFailure)
              await runtime.removeRuntimeApiKey("lean-plan");
          }
          const before = calls;
          const generationBeforeFailure = generation;
          const delegationContracts = () =>
            manager
              .getBranch()
              .filter(
                (row) =>
                  row.type === "custom_message" &&
                  row.customType === "pi-openspec-x/plan-mode-contract" &&
                  typeof row.content === "string" &&
                  row.content.includes("## 委托编排"),
              );
          routeToMissingCredentials = routeAuthFailure;
          await session.prompt(agentCommand);
          try {
            await vi.waitFor(() => expect(delegationStarts).toBe(1));
            expect(calls).toBe(before);
            expect(session.pendingMessageCount).toBe(0);
            await session.prompt(ordinaryFollowUp, {
              streamingBehavior: "followUp",
            });
            expect(session.pendingMessageCount).toBe(1);
          } finally {
            releaseInput();
            await session.waitForIdle();
          }
          expect(restoredAtAgentEnd).toBe(true);
          expect(sawOrdinaryFollowUp).toBe(true);
          expect(session.pendingMessageCount).toBe(0);
          expect(delegationStarts).toBe(1);
          expect(
            routeRequests.slice(before).map((request) => request.hasDelegation),
          ).not.toContain(true);
          expect(delegationContracts()).toHaveLength(0);
          expect(inputs.at(-1)).not.toContain(
            "These delegation instructions are active",
          );
          const leaseAcquiredBeforeError =
            coldNoCredentials && !routeAuthFailure;
          expect(generation).toBe(
            generationBeforeFailure + (leaseAcquiredBeforeError ? 1 : 0),
          );
          expect(selectedProfiles).toEqual(
            coldNoCredentials && routeAuthFailure ? [] : ["opsx-planner"],
          );
          if (coldNoCredentials && routeAuthFailure)
            expect(admitted).toEqual([]);
          expect(
            routeRequests.slice(before).map((request) => request.profile),
          ).toEqual(
            Array(calls - before).fill(
              coldNoCredentials && routeAuthFailure
                ? "operator"
                : "opsx-planner",
            ),
          );
          const beforeExplicitRetry = calls;
          await session.prompt(agentCommand);
          await session.waitForIdle();
          expect(calls).toBe(beforeExplicitRetry + 1);
          expect(
            inputs.at(-1)?.split("These delegation instructions are active"),
          ).toHaveLength(2);
          expect(delegationStarts).toBe(2);
          expect(routeRequests.at(-1)?.hasDelegation).toBe(true);
          expect(delegationContracts()).toHaveLength(1);
          expect(selectedProfiles).toEqual(["opsx-planner"]);
          expect(errors).toEqual([]);
          return;
        }
        async function retryAfterNativeAuthFailure(before: number) {
          if (before) await runtime.removeRuntimeApiKey("lean-plan");
          await session.prompt(agentCommand);
          await session.waitForIdle();
          expect(calls).toBe(before);
          expect(session.pendingMessageCount).toBe(0);
          const failure = manager
            .getBranch()
            .findLast(
              (row) =>
                row.type === "message" && row.message.role === "assistant",
            );
          expect(failure).toMatchObject({
            message: {
              stopReason: "error",
              errorMessage: expect.stringMatching(/not configured|No API key/i),
            },
          });
          expect(delegationStarts).toBe(1);
          expect(selectedProfiles).toEqual(["opsx-planner"]);
          expect(profile).toBe("opsx-planner");
          expect(notices).toEqual([]);
          expect(errors).toEqual([]);
          await runtime.setRuntimeApiKey("lean-plan", "local-only");
          expect(calls).toBe(before);
          const previousGeneration = generation;
          const directions = () =>
            manager
              .getBranch()
              .filter(
                (row) =>
                  row.type === "custom_message" &&
                  row.customType === "pi-openspec-x/plan-mode-contract" &&
                  typeof row.content === "string" &&
                  row.content.includes("## 委托编排"),
              );
          expect(directions()).toHaveLength(0);
          await session.prompt(
            "An ordinary message after Pi's authentication error.",
          );
          await session.waitForIdle();
          expect(calls).toBe(before + 1);
          expect(routeRequests.at(-1)?.hasDelegation).toBe(false);
          expect(generation).toBe(previousGeneration);
          expect(delegationStarts).toBe(1);
          await session.prompt(agentCommand);
          await vi.waitFor(() => expect(calls).toBe(before + 2));
          await session.waitForIdle();
          expect(routeRequests.at(-1)?.hasDelegation).toBe(true);
          expect(directions()).toHaveLength(1);
          expect(delegationStarts).toBe(2);
          expect(selectedProfiles).toEqual(["opsx-planner"]);
          expect(
            admitted.filter((line) => line.includes("plan_started")),
          ).toHaveLength(1);
          expect(session.pendingMessageCount).toBe(0);
          expect(errors).toEqual([]);
        }
        if (coldNoCredentials) {
          fs.mkdirSync(path.join(cwd, "openspec/changes/change-a"), {
            recursive: true,
          });
          await retryAfterNativeAuthFailure(0);
          return;
        }
        if (coldBusy) {
          fs.mkdirSync(path.join(cwd, "openspec/changes/change-a"), {
            recursive: true,
          });
          const first = session.prompt("Already running.");
          await firstStarted;
          try {
            await assertBusyRefusal(1);
          } finally {
            done();
          }
          await first;
          await session.waitForIdle();
          expect(calls).toBe(1);
          expect(dispatchedInputs).toEqual([]);
          expect(delegationStarts).toBe(0);
          expect(selectedProfiles).toEqual([]);
          await session.prompt(
            coldDirect ? "/fixture-plan --direct" : agentCommand,
          );
          await vi.waitFor(() => expect(calls).toBe(2));
          await session.waitForIdle();
          expect(errors).toEqual([]);
          expect(notices).toEqual([]);
          expect(startResults).toEqual([true]);
          expect(dispatchedInputs).toEqual(
            coldDirect ? [expect.stringContaining("OPSX IMPLEMENT START")] : [],
          );
          expect(delegationStarts).toBe(coldDirect ? 0 : 1);
          expect(selectedProfiles).toEqual(coldDirect ? [] : ["opsx-planner"]);
          return;
        }
        if (settlement) {
          fs.mkdirSync(path.join(cwd, "openspec/changes/change-a"), {
            recursive: true,
          });
          const first = session.prompt(
            coldSettlement ? "Finish this ordinary turn." : "/fixture-plan",
          );
          try {
            await vi.waitFor(() => expect(calls).toBe(1));
            await inputEntered;
            expect(calls).toBe(1);
            expect(delegationStarts).toBe(0);
            const priorResults = [...startResults];
            const branch = manager.getBranch();
            await session.prompt(agentCommand);
            expect(startResults).toEqual(priorResults);
            expect(delegationStarts).toBe(0);
            expect(calls).toBe(1);
            expect(manager.getBranch()).toEqual(branch);
            expect(notices).toEqual([]);
          } finally {
            releaseInput();
            await first;
          }
          await vi.waitFor(() => expect(calls).toBe(2));
          await session.waitForIdle();
          expect(delegationStarts).toBe(1);
          expect(startResults).toEqual(coldSettlement ? [true] : [true, true]);
          expect(selectedProfiles).toEqual(["opsx-planner"]);
          expect(
            admitted.filter((line) => line.includes("plan_started")),
          ).toHaveLength(1);
          expect(notices).toEqual([]);
          expect(errors).toEqual([]);
          return;
        }
        if (
          scenario === "supplement-reviewed" ||
          scenario === "cold-plan-reviewed"
        ) {
          const directory = path.join(cwd, "openspec/changes/change-a");
          fs.mkdirSync(path.join(directory, "specs/test"), { recursive: true });
          const artifacts = {
            "requirements.md": "confirmed",
            "proposal.md": "Proposal\n",
            "design.md": "Design\n\n## 委托编排\n1.1 serial.\n",
            "tasks.md": "- [ ] 1.1 Task\n",
            "specs/test/spec.md": "Spec\n",
          };
          for (const [file, body] of Object.entries(artifacts))
            fs.writeFileSync(path.join(directory, file), body);
          const { revisionHash } = readPlanRevision(cwd, "change-a");
          projectRecords(cwd).writeReview({
            changeId: "change-a",
            revisionHash,
            verdict: "OKAY",
            scope: "delegation",
            source: {
              requestId: "request",
              ownerRunId: "owner",
              nodeId: "node",
              runId: "run",
            },
          });
          const warm = scenario === "supplement-reviewed";
          if (warm) {
            await session.prompt("/fixture-plan");
            await vi.waitFor(() => expect(calls).toBe(1));
            await session.waitForIdle();
          }
          await session.prompt(agentCommand + " -- REVIEWED_NOTE");
          await session.waitForIdle();
          const request = inputs.at(-1);
          expect(request).toContain("REVIEWED_NOTE");
          expect(request).not.toContain("only after this request receives");
          expect(request).toContain("do not wait or poll");
          expect(request).toContain("explicitly requested adjustments first");
          expect(request).toContain(
            "a confirmed OKAY covers delegation for this revision",
          );
          expect(request).toContain(
            "report that no changes are needed and end this turn",
          );
          expect(request).toContain(
            "if it changed or lacks a confirmed OKAY covering delegation",
          );
          expect(inputs.at(-1)).toContain("add or revise only this section");
          expect(calls).toBe(warm ? 2 : 1);
          expect(delegationStarts).toBe(1);
          expect(selectedProfiles).toEqual(["opsx-planner"]);
          expect(
            admitted.filter((line) => line.includes("plan_started")),
          ).toHaveLength(1);
          expect(manager.getBranch()).toContainEqual(
            expect.objectContaining({
              customType: "pi-openspec-x/plan-mode-contract",
              content: expect.stringContaining(
                "Do not request another review solely because this command was repeated.",
              ),
            }),
          );
          expect(errors).toEqual([]);
          expect(notices).toEqual([]);
          for (const [file, body] of Object.entries(artifacts))
            expect(fs.readFileSync(path.join(directory, file), "utf8")).toBe(
              body,
            );
          const admission = {
            cwd,
            sessionManager: manager,
            hasUI: false,
            ui: runner.getUIContext(),
          };
          await expect(
            prepareImplementation("--agent change-a", admission),
          ).resolves.toMatchObject({ plan: { revisionHash } });
          fs.appendFileSync(
            path.join(directory, "design.md"),
            "Confirm predecessor output before reusing its worker.\n",
          );
          await expect(
            prepareImplementation("--agent change-a", admission),
          ).rejects.toThrow("no confirmed independent OKAY");
          return;
        }
        if (scenario === "refreshed-policy") {
          const directory = path.join(cwd, "openspec/changes/change-a");
          fs.mkdirSync(path.join(directory, "specs/test"), { recursive: true });
          for (const file of [
            "proposal.md",
            "requirements.md",
            "design.md",
            "tasks.md",
            "specs/test/spec.md",
          ])
            fs.writeFileSync(path.join(directory, file), "Fixture plan\n");
          manager.appendCustomEntry("fixture:planning-branch", {});
          await session.prompt("/opsx:flow plan change-a");
          await vi.waitFor(() => expect(calls).toBe(1));
          await session.waitForIdle();

          // Reapply the same profile via an observed Sandbox generation change.
          generation++;
          const branch = manager.getBranch();
          await session.prompt("/opsx:flow plan change-a");
          await session.prompt("/opsx:flow status");
          await session.prompt("/opsx:flow");
          expect(observations).toHaveLength(3);
          for (const status of observations)
            expect(status).toContain(
              "OpenSpec change-a: planning; independent review unconfirmed",
            );
          expect(manager.getBranch()).toEqual(branch);
          expect(dispatchedInputs).toHaveLength(1);
          expect(calls).toBe(1);

          await session.prompt(agentCommand);
          await vi.waitFor(() => expect(calls).toBe(2));
          await session.waitForIdle();
          expect(delegationStarts).toBe(1);

          const record = () =>
            projectRecords(cwd).readReview(
              "change-a",
              readPlanRevision(cwd, "change-a").revisionHash,
            );
          async function review() {
            reviewRequested = true;
            await session.prompt(
              "Send the current plan for independent review.",
            );
            await session.waitForIdle();
          }

          beforeVerdict = () => {
            generation++;
          };
          await review();
          const accepted = record();
          const toolResults = () =>
            manager
              .getBranch()
              .flatMap((row) =>
                row.type === "message" && row.message.role === "toolResult"
                  ? [row.message.content]
                  : [],
              );
          expect(accepted, JSON.stringify(toolResults())).toMatchObject({
            verdict: "OKAY",
            scope: "delegation",
            source: { runId: "review-run-1" },
          });

          beforeVerdict = () => {
            profile = "operator";
            generation++;
          };
          await review();
          expect(JSON.stringify(toolResults().at(-1))).toContain(
            "policy or ownership changed",
          );
          expect(record()).toEqual(accepted);
          await session.prompt("/opsx:flow plan change-a");
          expect(observations.at(-1)).toContain(
            "does not allow continuation; independent review OKAY",
          );
          await session.prompt(agentCommand);
          expect(notices.at(-1)).toContain("policy or ownership changed");

          profile = "opsx-planner";
          isolation = false;
          await review();
          expect(reviewDispatches).toBe(2);
          expect(record()).toEqual(accepted);
          isolation = true;
          beforeVerdict = () => {
            fs.appendFileSync(
              path.join(directory, "design.md"),
              "Revised plan.\n",
            );
          };
          await review();
          expect(reviewDispatches).toBe(3);
          expect(JSON.stringify(toolResults().at(-1))).toContain(
            "Plan changed during the native review",
          );
          expect(record()).toBeUndefined();

          manager.resetLeaf();
          await session.prompt("/opsx:flow status change-a");
          expect(observations.at(-1)).toContain("not active in this session");
          expect(selectedProfiles).toEqual(["opsx-planner"]);
          expect(
            admitted.filter((line) => line.includes("plan_started")),
          ).toHaveLength(1);
          expect(errors).toEqual([]);
          return;
        }
        if (scenario === "agent-roundtrip") {
          fs.writeFileSync(path.join(cwd, "probe.txt"), "PROBE_RESULT");
          for (let run = 0; run < 3; run++) {
            await session.prompt(agentCommand + " -- RUN_NOTE_" + run);
            if (run === 0) {
              try {
                await firstStarted;
                const raw = session.messages.filter(
                  (m) =>
                    m.role !== "custom" ||
                    m.customType !== "pi-openspec-x/plan-mode-contract",
                );
                const projected = await runner.emitContext(raw);
                const contracts = projected.filter(
                  (m) =>
                    m.role === "custom" &&
                    m.customType === "pi-openspec-x/plan-mode-contract",
                );
                expect(contracts).toHaveLength(2);
                expect(JSON.stringify(contracts[0])).toContain(
                  "OPSX PLAN MODE",
                );
                expect(JSON.stringify(contracts[1])).toContain("## 委托编排");
                expect(
                  await runner.emitContext(structuredClone(projected)),
                ).toEqual(projected);
                expect(await runner.emitContext(raw)).toEqual(projected);
                const compacted = [
                  {
                    role: "user" as const,
                    content: "summary",
                    timestamp: Date.now(),
                  },
                ];
                expect(await runner.emitContext(compacted)).toEqual(compacted);
              } finally {
                done();
              }
            }
            await session.waitForIdle();
            expect(inputs).toHaveLength((run + 1) * 3);
            for (const [step, input] of inputs.slice(run * 3).entries()) {
              const current = input.slice(input.lastIndexOf("RUN_NOTE_" + run));
              expect(current.split("## 委托编排")).toHaveLength(2);
              expect(input.split("## 委托编排")).toHaveLength(run + 2);
              expect(current.split("PROBE_RESULT")).toHaveLength(step + 1);
              if (step) {
                expect
                  .soft(
                    current.indexOf("## 委托编排"),
                    "run " + run + " step " + step,
                  )
                  .toBeLessThan(current.indexOf("probe-"));
                const rows = JSON.parse(input);
                expect.soft(rows.at(-1)).toMatchObject({
                  role: "toolResult",
                  toolCallId: "probe-" + (run * 3 + step),
                });
                expect.soft(rows.at(-2).role).toBe("assistant");
              }
            }
          }
          expect(errors).toEqual([]);
          return;
        }
        const refused =
          scenario === "off" ||
          scenario === "replaced" ||
          scenario === "lost-role-write";
        if (scenario === "busy") {
          const first = session.prompt("Already running.");
          await firstStarted;
          try {
            await session.prompt("/opsx:flow plan change-a -- PLAN_NOTE");
          } finally {
            done();
          }
          await first;
        } else
          await session.prompt(
            scenario === "agent-plan"
              ? agentCommand + " -- PLAN_NOTE"
              : scenario === "idle" || scenario === "replaced"
                ? "/opsx:flow plan change-a -- PLAN_NOTE"
                : "/fixture-plan",
          );
        // sendUserMessage returns before input hooks and prompt preflight finish;
        // waitForIdle alone can observe the idle gap before the run starts.
        if (refused)
          await vi.waitFor(() =>
            expect(manager.getBranch()).toContainEqual(
              expect.objectContaining({
                customType: "pi-openspec-x/plan-notice",
              }),
            ),
          );
        else await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
        if (scenario.startsWith("supplement-")) {
          await session.waitForIdle();
          const directory = path.join(cwd, "openspec/changes/change-a");
          fs.mkdirSync(path.join(directory, "specs/test"), { recursive: true });
          for (const [file, value] of Object.entries({
            "requirements.md": "confirmed",
            "proposal.md": "Proposal\n",
            "design.md": "Design\n",
            "tasks.md": "- [ ] 1.1 Task\n",
            "specs/test/spec.md": "Spec\n",
          }))
            fs.writeFileSync(path.join(directory, file), value);
          if (scenario === "supplement-busy" || duringStart) {
            const first = session.prompt(
              duringStart
                ? "Hold before the core agent starts."
                : "Already running.",
            );
            try {
              await (duringStart ? compactStarted : firstStarted);
              await assertBusyRefusal(duringStart ? 1 : 2);
            } finally {
              finishCompaction();
              done();
              await first;
            }
            await session.waitForIdle();
            expect(calls).toBe(2);
            expect(dispatchedInputs).toHaveLength(1);
            await session.prompt(agentCommand);
            await vi.waitFor(() => expect(calls).toBe(3));
            expect(startResults).toEqual([true, true]);
          } else if (scenario === "supplement-starting-duplicate") {
            await session.prompt(agentCommand);
            try {
              await vi.waitFor(() => expect(delegationStarts).toBe(1));
              await inputEntered;
              await assertBusyRefusal(1);
              expect(dispatchedInputs).toHaveLength(1);
            } finally {
              releaseInput();
            }
            await vi.waitFor(() => expect(calls).toBe(2));
            expect(delegationStarts).toBe(1);
          } else if (scenario === "supplement-running") {
            await session.prompt(agentCommand);
            try {
              await firstStarted;
              await assertBusyRefusal(2);
            } finally {
              done();
            }
            await session.waitForIdle();
            fs.mkdirSync(path.join(cwd, "openspec/changes/change-b"));
            await session.prompt("/fixture-plan --conflicts");
            await session.prompt(agentCommand);
            await vi.waitFor(() => expect(calls).toBe(3));
            expect(startResults).toEqual([true, true, true]);
          } else if (compacting) {
            await retryAfterCompaction(1);
          } else if (scenario === "supplement-no-credentials") {
            await retryAfterNativeAuthFailure(1);
            return;
          } else {
            await session.prompt(agentCommand + " -- PLAN_NOTE");
            await vi.waitFor(() => expect(calls).toBe(2));
          }
          await session.waitForIdle();
          expect(
            fs.readFileSync(path.join(directory, "tasks.md"), "utf8"),
          ).toBe("- [ ] 1.1 Task\n");
          expect(selectedProfiles).toEqual(["opsx-planner"]);
        }
        await session.waitForIdle();
        expect(errors).toEqual([]);
        let planCalls = refused ? 0 : 1;
        if (
          [
            "supplement-busy",
            "supplement-running",
            "supplement-during-start",
          ].includes(scenario)
        ) {
          planCalls = 3;
        } else if (
          [
            "supplement-idle",
            "supplement-compacting",
            "supplement-early-compact",
            "supplement-starting-duplicate",
          ].includes(scenario)
        ) {
          planCalls = 2;
        }
        expect(inputs.join("")).not.toContain("BUSY_REJECTED");
        expect(calls).toBe(planCalls + Number(scenario === "busy"));
        if (
          ["busy", "idle", "agent-plan", "supplement-idle"].includes(scenario)
        ) {
          expect(inputs.at(-1)?.split("PLAN_NOTE")).toHaveLength(2);
          expect(inputs.slice(0, -1).join("")).not.toContain("PLAN_NOTE");
        }
        expect(policyChangedCalls).toBe(planCalls);
        expect(
          admitted.filter((event) => event.includes("plan_started")),
        ).toHaveLength(refused ? 0 : 1);
        expect(profile).toBe(refused ? "operator" : "opsx-planner");
        if (scenario === "lost-role-write") {
          expect(droppedRoleWrites).toBe(1);
          expect(selectedProfiles).toEqual(["opsx-planner", "operator"]);
          const branch = manager.getBranch();
          expect(branch).not.toContainEqual(
            expect.objectContaining({
              customType: "pi-openspec-x/plan-mode-contract",
            }),
          );
          expect(branch).toContainEqual(
            expect.objectContaining({
              customType: "pi-openspec-x/plan-notice",
              content: expect.stringContaining(
                "Mode identity append was not confirmed",
              ),
            }),
          );
        }
        const branch = manager.getBranch();
        const planningStarts = branch.filter((row) =>
          row.type === "custom_message" &&
          row.customType === "pi-openspec-x/delegation-start"
            ? JSON.stringify(row.content).includes("OPSX PLAN START")
            : row.type === "message" &&
              row.message.role === "user" &&
              JSON.stringify(row.message.content).includes("OPSX PLAN START"),
        );
        expect(planningStarts).toHaveLength(scenario === "replaced" ? 0 : 1);
        expect(
          branch.filter(
            (row) =>
              row.type === "custom_message" &&
              row.customType === "pi-openspec-x/delegation-start" &&
              JSON.stringify(row.content).includes("OPSX PLAN SUPPLEMENT"),
          ),
        ).toHaveLength(
          Number(scenario === "supplement-running") +
            Number(scenario.startsWith("supplement-")),
        );
        expect(
          manager
            .getBranch()
            .some(
              (row) =>
                row.type === "custom_message" &&
                row.customType === "pi-openspec-x/plan-phase",
            ),
        ).toBe(false);
      } finally {
        done();
        releaseInput();
        await session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
        session.dispose();
        await runtime.settleCredentialWrites();
      }
      expect(profile).toBe("operator");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
  15_000,
);

test.each([
  "direct",
  "explore-direct",
  "explore-direct-fresh",
  "explore-direct-changed",
  "explore-agent",
  "direct-during-supplement",
  "direct-during-revising-supplement",
  "direct-during-supplement-before-context",
  "direct-during-revising-supplement-before-context",
  "agent",
  "agent-off",
  "binding-fails",
  "unresumed",
  "public-replan-probe",
  "agent-replan-probe",
  "rollback-replan-probe",
] as const)(
  "lean production implementation handoff with native Goal-X (%s)",
  async (scenario) => {
    const cwd = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "lean-impl-sdk-")),
    );
    const fixtureGoals: string[] = [];
    const goalDir = path.join(cwd, "goals");
    const nested = scenario.startsWith("explore-");
    const sandboxEntry = path.resolve(
      import.meta.dirname,
      "../../pi-sandbox/index.ts",
    );
    const replans = scenario.endsWith("replan-probe");
    const duringSupplement = scenario.startsWith("direct-during-");
    const beforeContext = scenario.endsWith("-before-context");
    const revisesPlan = scenario.startsWith("direct-during-revising-");
    try {
      const agentDir = path.join(cwd, "agent");
      fs.mkdirSync(agentDir);
      if (nested) {
        vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
        fs.writeFileSync(
          path.join(agentDir, "sandbox.json"),
          JSON.stringify({
            enabled: true,
            network: { disabled: true },
            filesystem: { allowWrite: [cwd] },
            profiles: { operator: { filesystem: { allowWrite: [cwd] } } },
          }),
        );
      }
      fs.mkdirSync(path.join(cwd, ".pi"));
      fs.writeFileSync(
        path.join(cwd, ".pi/pi-goal-x-settings.json"),
        JSON.stringify({
          goalsRoot: goalDir,
          maxAutonomousRuns: 5,
          autoSelectSingleGoal: false,
        }),
      );
      const change = path.join(cwd, "openspec/changes/change-a");
      fs.mkdirSync(path.join(change, "specs"), { recursive: true });
      for (const file of [
        "proposal.md",
        "requirements.md",
        "design.md",
        "tasks.md",
        "specs/capability.md",
      ])
        fs.writeFileSync(
          path.join(change, file),
          file === "tasks.md" ? "- [ ] 1.1 Implement\n" : "Specification\n",
        );
      if (scenario !== "direct")
        fs.appendFileSync(
          path.join(change, "design.md"),
          "\n## 委托编排\n1.1: use one worker; execute serially.\n",
        );
      if (scenario === "agent")
        fs.appendFileSync(
          path.join(change, "proposal.md"),
          "\n<!-- opsx:post-delivery-self-check -->\n",
        );
      const { revisionHash } = readPlanRevision(cwd, "change-a");
      const records = projectRecords(cwd);
      records.writeReview({
        changeId: "change-a",
        revisionHash,
        verdict: "OKAY",
        ...(duringSupplement ? {} : { scope: "delegation" as const }),
        source: {
          requestId: "review-request",
          ownerRunId: "review-owner",
          nodeId: "review-node",
          runId: "review-run",
        },
      });
      const verified =
        nested ||
        scenario === "agent" ||
        scenario === "direct" ||
        scenario === "unresumed" ||
        replans;
      const scoped = path.join(cwd, "scoped.txt");
      if (verified) {
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd, encoding: "utf8" });
        git("init", "-q");
        fs.writeFileSync(
          path.join(cwd, ".gitignore"),
          "/.pi/\n/agent/\n/goals/\n/sessions/\n",
        );
        fs.writeFileSync(scoped, "original\n");
        fs.writeFileSync(path.join(cwd, "final-scope.txt"), "original\n");
        fs.writeFileSync(path.join(cwd, "preexisting.txt"), "original\n");
        git("add", ".");
        const tree = git("write-tree").trim();
        const commit = git(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit-tree",
          tree,
          "-m",
          "Fixture tree",
        ).trim();
        git("update-ref", "HEAD", commit);
        fs.writeFileSync(
          path.join(cwd, "preexisting.txt"),
          "preexisting edit\n",
        );
      }
      let manager = sdk.SessionManager.create(cwd, path.join(cwd, "sessions"));
      const modelRuntime = await sdk.ModelRuntime.create({
        allowModelNetwork: false,
        refreshOnCreate: false,
        authPath: path.join(agentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: path.join(agentDir, "cache.json"),
      });
      const mode =
        scenario === "explore-agent" ||
        scenario === "agent" ||
        scenario === "agent-off" ||
        scenario === "agent-replan-probe"
          ? "agent"
          : "direct";
      let live:
        | Awaited<ReturnType<typeof loadVersionedSandboxService>>
        | undefined;
      let discussing = false;
      const selections: (string | undefined)[] = [];
      let releaseResume!: () => void;
      const waitResume = new Promise<void>((resolve) => {
        releaseResume = resolve;
      });
      let preparing = false;
      let pendingProbe: Promise<{ block?: boolean } | undefined> | undefined;
      let profile = "operator",
        generation = 0,
        calls = 0,
        reads = 0;
      let nextRequest: { name: string; arguments: JsonObject } | undefined;
      let supplementReached = false;
      let finishSupplement!: () => void;
      const finishSupplementSignal = new Promise<void>((resolve) => {
        finishSupplement = resolve;
      });
      const planTurns = duringSupplement ? 2 : 0;
      const auditResults: string[] = [];
      const lifecycle: unknown[] = [];
      let completedEvidence:
        | (() => { completedAt?: string; evidence?: string })
        | undefined;
      let taskStatus: (() => string | undefined) | undefined;
      let readTasks: (() => unknown) | undefined;
      let shouldDefer: ((goalId: string) => boolean) | undefined;
      let fixtureVeto = true;
      let nativeWorkActive = false;
      let firstReplanInput = "";
      let captureSuccessor = false;
      let successorInput = "";
      const applyCommand =
        "openspec instructions apply --change change-a --json";
      let planningReplan = false,
        refusePlanner = false,
        refuseAgent = false,
        refuseRestore = false;
      let fillSuccessorGuardSlots = false;
      const fixtureGuards: (() => void)[] = [];
      let finalAuditRevision = revisionHash;
      let completed = false;
      // Load the peer's real tool registrations at runtime against the host SDK.
      // The peer is compiled against its own workspace SDK, not this pinned host.
      const goalToolsPath = fileURLToPath(
        new URL("../../pi-goal-x/extensions/goal-tools.ts", import.meta.url),
      );
      const { registerGoalTools } = await import(
        /* @vite-ignore */ goalToolsPath
      );
      modelRuntime.registerProvider("lean-implementation", {
        api: "lean-implementation",
        apiKey: "local-only",
        baseUrl: "http://127.0.0.1:1/not-used",
        models: [
          {
            id: "local",
            name: "Local fixture",
            api: "lean-implementation",
            input: ["text"],
            output: ["text" as const],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 64000,
            maxTokens: 512,
          },
        ],
        streamSimple(model, context) {
          if (live) profile = live.getProfile() ?? "";
          if (discussing) expect(profile).toBe("opsx-explore");
          else calls++;
          if (captureSuccessor && !successorInput)
            successorInput = JSON.stringify(context.messages);
          if (planningReplan && !firstReplanInput)
            firstReplanInput = JSON.stringify(context.messages);
          const planning =
            planningReplan ||
            calls <= planTurns ||
            (revisesPlan && calls === 3);
          const expectedProfile =
            mode === "agent" && !completed ? "opsx-agent" : "operator";
          if (!discussing)
            expect(profile).toBe(planning ? "opsx-planner" : expectedProfile);
          if (calls === planTurns + 1 && profile !== "opsx-planner") {
            const handoff = JSON.stringify(context.messages);
            for (const step of [
              applyCommand,
              "from disk before starting",
              "stop and reconcile",
              "report remaining work",
              "do not sync tasks.md",
              "Do not archive as a side effect",
            ])
              expect(handoff).toContain(step);
            expect(launchObjective(context.messages)).not.toContain(
              applyCommand,
            );
            const fallback =
              "If it cannot be resumed, hand the checked outputs, decisions and verification to a new worker; never guess a run ID.";
            if (mode === "agent") {
              expect(handoff).toContain(
                "Explicitly name every assigned task ID, order, allowed scope and verification.",
              );
              expect(handoff).toContain(
                "only by the exact owned run ID and worktree",
              );
              expect(handoff).toContain(fallback);
              expect(handoff).toContain(
                "when independence cannot be confirmed, run serially",
              );
              expect(handoff).toContain(
                "leave it open if its own outcome cannot be confirmed",
              );
            } else {
              expect(handoff).toContain(
                "Implement and verify directly in task order",
              );
              expect(handoff).not.toContain(fallback);
            }
          }
          if (scenario === "binding-fails" && calls === 1)
            fs.symlinkSync(agentDir, path.join(cwd, ".pi/opsx/bindings"));
          const tool =
            calls === planTurns + 1 && profile !== "opsx-planner"
              ? {
                  name: "create_goal",
                  arguments: { objective: launchObjective(context.messages) },
                }
              : nextRequest;
          nextRequest = undefined;
          const message: AssistantMessage = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            stopReason: tool ? "toolUse" : "stop",
            content: tool
              ? [{ type: "toolCall", id: `native-tool-${calls}`, ...tool }]
              : [{ type: "text", text: "Fixture turn ended." }],
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            timestamp: Date.now(),
          };
          const stream = createAssistantMessageEventStream();
          void (async () => {
            if (duringSupplement && !beforeContext && calls === 2) {
              supplementReached = true;
              await finishSupplementSignal;
            }
            stream.push({
              type: "done",
              reason: tool ? "toolUse" : "stop",
              message,
            });
            stream.end(message);
          })();
          return stream;
        },
      });
      const errors: string[] = [];
      const makeLoader = (project: string) =>
        new sdk.DefaultResourceLoader({
          cwd: project,
          agentDir,
          noExtensions: true,
          additionalExtensionPaths: nested ? [sandboxEntry] : [],
          noSkills: true,
          noContextFiles: true,
          noPromptTemplates: true,
          noThemes: true,
          extensionFactories: [
            (pi) => {
              const core = createGoalCore(pi, {
                async runCompletionAuditor(input) {
                  expect(input.settings?.auditor?.agent).toBe("opsx-reviewer");
                  expect(input.settings?.auditor?.instructions).toContain(
                    finalAuditRevision,
                  );
                  expect(input.changeManifest).toContain("scoped.txt");
                  if (replans)
                    expect(input.changeManifest).toContain("final-scope.txt");
                  expect(input.changeManifest).not.toContain("preexisting.txt");
                  const launch = {
                    agent: "opsx-reviewer",
                    ownerRunId: input.goal.id,
                    nodeId: `goal-completion:${input.goal.id}:test`,
                    requestId: "sdk-audit-launch",
                  };
                  expect(
                    input.beforeAuditLaunch?.({ ...launch, agent: "scout" }),
                  ).toBe(false);
                  expect(
                    input.beforeAuditLaunch?.({
                      ...launch,
                      ownerRunId: "other-goal",
                    }),
                  ).toBe(false);
                  expect(input.beforeAuditLaunch?.(launch)).toBe(true);
                  const approved = auditResults.length > 0;
                  auditResults.push(approved ? "approved" : "disapproved");
                  return {
                    approved,
                    disapproved: !approved,
                    output: approved
                      ? "Verified the fixture"
                      : "Missing fixture evidence",
                  };
                },
              });
              if (nested)
                pi.events.on(GOAL_WORKFLOW_BEFORE_RESUME_EVENT, () => {
                  pendingProbe = session.extensionRunner.emitToolCall({
                    type: "tool_call",
                    toolName: "update_goal",
                    toolCallId: "during-resume",
                    input: { status: "complete" },
                  });
                });
              if (scenario === "explore-direct-changed")
                pi.events.on(GOAL_WORKFLOW_BEFORE_RESUME_EVENT, () => {
                  void live?.setProfile(undefined);
                });
              if (replans) {
                pi.events.on(GOAL_WORKFLOW_BEFORE_RESUME_EVENT, (raw) => {
                  const event = raw as GoalWorkflowResumeEvent;
                  if (
                    !fillSuccessorGuardSlots ||
                    !event.goalId.startsWith("successor-")
                  )
                    return;
                  for (let i = 0; i < 32; i++) {
                    fixtureGuards.push(
                      registerGoalWorkflowGuard(
                        event.sessionId,
                        event.goalId,
                        `fixture-guard-${i}`,
                        () => ({ ok: true }),
                      ),
                    );
                  }
                });
              }
              taskStatus = () => core.state.goal?.taskList?.tasks[0]?.status;
              readTasks = () => structuredClone(core.state.goal?.taskList);
              completedEvidence = () => {
                const task = core.state.goal?.taskList?.tasks.find(
                  ({ id }) => id === "1.1",
                );
                return {
                  completedAt: task?.completedAt,
                  evidence: task?.evidence,
                };
              };
              if (replans || nested)
                pi.registerCommand("fixture-unfocus", {
                  description: "Drop native focus",
                  handler: async (_args, ctx) => {
                    core.focus.setFocus(null, ctx, "cleared");
                  },
                });
              registerGoalCommands(core);
              registerGoalEvents(core);
              registerGoalTools(core);
            },
            async (pi) => {
              pi.registerTool({
                name: "subagent",
                label: "Native result fixture",
                description:
                  "Deliver the public result shape without a remote child",
                parameters: { type: "object", properties: {} },
                async execute() {
                  return {
                    content: [
                      {
                        type: "text",
                        text: "Fixture worker result is available.",
                      },
                    ],
                    details: {
                      mode: "single",
                      runId: "fixture-native-worker",
                      results: [
                        {
                          index: 0,
                          agent: "opsx-worker",
                          exitCode: 0,
                          acceptance: { status: "checked" },
                        },
                      ],
                    },
                  };
                },
              });
              await probeGoalXDependency();
              const entry = registerPlanEntry(pi, {
                service: async (sessionId) => {
                  reads++;
                  if (live) return live;
                  return {
                    getProfile: () => profile,
                    listProfiles: () => ["operator", "opsx-agent"],
                    async setProfile(name) {
                      if ((!name || name === "operator") && refuseRestore)
                        return {
                          ok: false,
                          message: "Fixture refuses policy restore",
                        };
                      profile = name ?? "operator";
                      generation++;
                      return { ok: true };
                    },
                    getPolicySnapshot: () => ({
                      version: 1,
                      sessionId,
                      generation,
                      selectedProfile: profile,
                      initialized: true,
                      filesystemEnforced:
                        scenario !== "agent-off" &&
                        !(profile === "opsx-planner" && refusePlanner) &&
                        !(profile === "opsx-agent" && refuseAgent),
                      writeBoundary: {
                        allowWrite: ["openspec/**"],
                        denyWrite: [
                          path.join(
                            cwd,
                            "openspec/changes/change-a/requirements.md",
                          ),
                        ],
                      },
                    }),
                  };
                },
              });
              if (beforeContext) {
                pi.on("before_agent_start", async (event) => {
                  if (
                    !("message" in event) ||
                    event.message.customType !==
                      "pi-openspec-x/delegation-start" ||
                    calls !== 1
                  )
                    return;
                  supplementReached = true;
                  await finishSupplementSignal;
                });
              }
              if (replans) {
                let ownerSession: string | null = null;
                const unregisterResponder =
                  registerSupervisorResponderEventListener(
                    pi,
                    () => ownerSession,
                  );
                pi.on("session_start", (_event, ctx) => {
                  ownerSession = ctx.sessionManager.getSessionId();
                });
                pi.on("session_shutdown", () => unregisterResponder());
                registerNativePlanReviewTool(pi, entry);
                pi.events.on(
                  "prompt-template:subagent:request",
                  (value: unknown) => {
                    const req = value as {
                      requestId: string;
                      ownerRunId: string;
                      nodeId: string;
                      agent: string;
                      task: string;
                    };
                    expect(req.task).toContain(finalAuditRevision);
                    expect(req.task.includes("Required review item")).toBe(
                      mode === "agent",
                    );
                    pi.events.emit("prompt-template:subagent:response", {
                      requestId: req.requestId,
                      ownerRunId: req.ownerRunId,
                      nodeId: req.nodeId,
                      agent: req.agent,
                      runId: "fixture-replan-review",
                      status: "completed",
                      exitCode: 0,
                      result: {
                        kind: "structured",
                        value: {
                          summary: "Revised specification checked",
                          verdict: "OKAY",
                          issues: [],
                        },
                      },
                    });
                  },
                );
              }
              const inventory =
                nested || replans || scenario === "unresumed"
                  ? registerCancelSubagentInventory(pi)
                  : undefined;
              if (inventory)
                pi.events.on("subagents:rpc:v1:request", (raw) => {
                  const { requestId, method } = raw as {
                    requestId: string;
                    method: string;
                  };
                  expect(["status", "ping"]).toContain(method);
                  pi.events.emit(`subagents:rpc:v1:reply:${requestId}`, {
                    version: 1,
                    requestId,
                    method,
                    success: true,
                    data:
                      method === "ping"
                        ? {
                            session: { sessionId: manager.getSessionId() },
                            capabilities: { stop: true },
                          }
                        : {
                            fleet: {
                              version: 1,
                              totalActive: nativeWorkActive ? 1 : 0,
                              entries: [],
                              omitted: 0,
                            },
                            asyncSnapshot: {
                              kind: "pi-subagents.async-status-snapshot",
                              version: 1,
                              runs: [],
                              omitted: {
                                runs: 0,
                                children: 0,
                                byteLimitExceeded: false,
                              },
                            },
                          },
                  });
                });
              if (scenario === "explore-direct-fresh") {
                const prepare = entry.prepareResume.bind(entry);
                entry.prepareResume = async (...args) => {
                  preparing = true;
                  await waitResume;
                  return prepare(...args);
                };
              }
              const implementation = registerImplementationEntry(
                pi,
                entry,
                inventory,
              );
              pi.events.on("pi-openspec-x:lifecycle:v1", (event) =>
                lifecycle.push(event),
              );
              let checkpointSessionId: string | undefined;
              pi.on("session_start", (_event, ctx) => {
                checkpointSessionId = ctx.sessionManager.getSessionId();
              });
              shouldDefer = (goalId) =>
                shouldDeferGoalAutoContinue(pi.events, {
                  sessionId: checkpointSessionId ?? manager.getSessionId(),
                  goalId,
                });
              // Keep the goal active; only the test driver supplies model turns.
              pi.events.on("pi-goal:before-auto-continue:v1", (value) => {
                if (
                  fixtureVeto &&
                  value &&
                  typeof value === "object" &&
                  "defer" in value &&
                  typeof value.defer === "function"
                )
                  value.defer({
                    owner: "fixture",
                    reason: "Manual SDK test driver",
                  });
              });
              const readStatus = createProjectFlowStatus(entry);
              if (nested)
                pi.events.on("pi-sandbox:profile-changed:v1", () => {
                  selections.push(live?.getProfile());
                });
              entry.explore = registerFlowExplore(pi, entry);
              registerFlowCommand(pi, {
                explore: entry.explore.start,
                exploreTransition: entry.explore.isTransitioning,
                resume: implementation.resume,
                selectChange: registerFlowChangeSelection(
                  pi,
                  createCurrentChangeReader(pi, entry),
                ),
                async plan(id, ctx, agentPlanning, message) {
                  if (
                    inventory &&
                    !agentPlanning &&
                    (await implementation.replan(id, ctx, message))
                  )
                    return;
                  return entry.start(
                    id,
                    ctx,
                    undefined,
                    agentPlanning,
                    undefined,
                    message,
                  );
                },
                implement: implementation.start,
                status: readStatus,
                ...((nested || scenario === "rollback-replan-probe") &&
                inventory
                  ? {
                      cancel: registerProjectFlowCancel(
                        pi,
                        implementation.prepareClear,
                        inventory,
                      ),
                    }
                  : {}),
              });
              pi.registerCommand("fixture-read-only-status", {
                description:
                  "Exercise the read-only project binding without a lease",
                handler: async (_args, ctx) => {
                  const before = manager.getLeafId();
                  const inactive = createProjectFlowStatus({
                    observeActivity: () => undefined,
                  });
                  expect(await inactive(ctx)).toContain(
                    "bound; not active in this session; independent review OKAY",
                  );
                  expect(manager.getLeafId()).toBe(before);
                },
              });
            },
          ],
        });
      async function openSession(project = cwd, sessionManager = manager) {
        const loader = makeLoader(project);
        await loader.reload();
        const { session } = await sdk.createAgentSession({
          cwd: project,
          agentDir,
          modelRuntime,
          resourceLoader: loader,
          model: modelRuntime.getModel("lean-implementation", "local"),
          sessionManager,
          tools: [
            ...(nested ? ["bash"] : []),
            "create_goal",
            "set_goal_tasks",
            "update_goal_task",
            "update_goal",
            ...(replans ? ["opsx_review_spec", "propose_goal_draft"] : []),
            "subagent",
          ],
          settingsManager: sdk.SettingsManager.inMemory({
            retry: { enabled: false },
            compaction: { enabled: false },
          }),
        });
        await session.bindExtensions({
          commandContextActions: {
            waitForIdle: () => session.waitForIdle(),
            newSession: async () => ({ cancelled: true }),
            fork: async () => ({ cancelled: true }),
            switchSession: async () => ({ cancelled: true }),
            navigateTree: (id, opts) => session.navigateTree(id, opts),
            reload: async () => {},
          },
          mode: "print",
          abortHandler: () => {
            void session.abort();
          },
          onError: (error) => errors.push(error.error),
        });
        return session;
      }
      let session = await openSession();
      try {
        expect(session.getActiveToolNames()).toContain("create_goal");
        const discuss = async () => {
          discussing = true;
          const runner = session.extensionRunner;
          const ui = runner.getUIContext();
          runner.setUIContext(
            { ...ui, notify: (message) => errors.push(message) },
            "rpc",
          );
          await session.prompt("/opsx:flow explore Discuss");
          await vi.waitFor(() =>
            expect(
              live?.getProfile(),
              JSON.stringify([calls, selections, errors]).slice(-520),
            ).toBe("opsx-explore"),
          );
          await session.waitForIdle();
          runner.setUIContext(ui, "print");
          discussing = false;
        };
        if (nested) {
          const peer = await import(/* @vite-ignore */ sandboxEntry);
          peer.registerSandboxProfiles(buildSandboxProfiles());
          live = await loadVersionedSandboxService(manager.getSessionId());
          expect((await live.setProfile("operator")).ok).toBe(true);
          await discuss();
        }
        const implement = `/opsx:flow implement --${mode} change-a`;
        if (scenario === "direct") {
          const unrelated = {
            goalId: "unrelated-goal",
            changeId: "change-a-extra",
            mode: "direct",
            revisionHash,
          } as const;
          records.bindGoal(unrelated);
          const digest = createHash("sha256")
            .update(unrelated.goalId)
            .digest("hex");
          fs.writeFileSync(
            path.join(
              cwd,
              ".pi",
              "opsx",
              "bindings",
              `${unrelated.changeId}--${digest}.json`,
            ),
            "{",
          );
        }
        if (duringSupplement) {
          await session.prompt("/opsx:flow plan change-a");
          await vi.waitFor(() => expect(calls).toBe(1));
          await session.waitForIdle();
          await session.prompt("/opsx:flow plan --agent change-a");
          try {
            await vi.waitFor(() => expect(supplementReached).toBe(true));
            expect(calls).toBe(beforeContext ? 1 : 2);
            expect(session.pendingMessageCount).toBe(0);
            await session.prompt(implement);
            await vi.waitFor(() => expect(session.pendingMessageCount).toBe(1));
            expect(calls).toBe(beforeContext ? 1 : 2);
            expect(profile).toBe("opsx-planner");
            if (revisesPlan)
              fs.appendFileSync(
                path.join(change, "design.md"),
                "Changed delegation notes.\n",
              );
          } finally {
            finishSupplement();
            await session.waitForIdle();
          }
          expect(session.pendingMessageCount).toBe(0);
          expect(JSON.stringify(manager.getBranch())).not.toContain(
            "queued startup was invalidated",
          );
          if (revisesPlan) {
            expect(calls).toBe(2);
            expect(profile).toBe("opsx-planner");
            expect(JSON.stringify(lifecycle)).not.toContain(
              "implement_started",
            );
            expect(JSON.stringify(manager.getBranch())).toContain(
              "no confirmed independent OKAY",
            );
            expect(
              fs.existsSync(goalDir)
                ? fs.readdirSync(goalDir).filter((x) => x.endsWith(".md"))
                : [],
            ).toEqual([]);
            // The rejected handoff must leave the original planner reusable.
            await session.prompt("/opsx:flow plan --agent change-a");
            await session.waitForIdle();
            expect(calls).toBe(3);
            expect(profile).toBe("opsx-planner");
            return;
          }
        } else {
          await session.prompt(implement);
          await session.waitForIdle();
        }
        expect(errors).toEqual([]);
        const creation = manager
          .getBranch()
          .flatMap((row) => {
            if (row.type !== "custom" || row.customType !== "pi-goal-focus")
              return [];
            const data = row.data as
              | { reason?: unknown; focusedGoalId?: unknown }
              | undefined;
            return data?.reason === "created" &&
              typeof data.focusedGoalId === "string"
              ? [data.focusedGoalId]
              : [];
          })
          .at(-1);
        expect(reads).toBe(duringSupplement ? 2 : 1);
        if (scenario === "agent-off") {
          expect(calls).toBe(0);
          expect(creation).toBeUndefined();
          expect(lifecycle).toEqual([]);
          expect(profile).toBe("operator");
          return;
        }
        // In print mode Goal-X 0.13 returns the create_goal result to the model
        // for a final reply instead of terminating on the tool call.
        const startupCalls = planTurns + (scenario === "binding-fails" ? 1 : 2);
        expect(calls).toBe(startupCalls);
        expect(creation).toEqual(expect.any(String));
        if (!creation) throw new Error("Expected a native goal creation");
        const goalId = creation;
        fixtureGoals.push(goalId);
        if (duringSupplement) {
          expect(records.readBinding(goalId)).toMatchObject({
            goalId,
            mode: "direct",
            revisionHash,
          });
          expect(
            lifecycle.map((row) => (row as { type?: string }).type),
          ).toEqual(["plan_started", "mode_exited", "implement_started"]);
          return;
        }
        await session.prompt(`/opsx:flow implement --${mode} change-a`);
        await session.waitForIdle();
        expect(calls).toBe(startupCalls);
        expect(JSON.stringify(manager.getBranch())).toContain(
          "An implementation is already active or pending",
        );
        if (scenario === "binding-fails") {
          expect(
            fs
              .readdirSync(agentDir)
              .some((name) => /--[a-f0-9]{64}\.json$/.test(name)),
          ).toBe(false);
          expect(JSON.stringify(manager.getBranch())).toContain(
            "OpenSpec goal binding or audit is not ready",
          );
        } else {
          expect(records.readBinding(goalId)).toEqual({
            changeId: "change-a",
            mode,
            revisionHash,
            goalId,
          });
          expect(JSON.stringify(manager.getBranch())).not.toContain(
            "OpenSpec goal binding or audit is not ready",
          );
          async function call(name: string, args: JsonObject) {
            nextRequest = { name, arguments: args };
            await session.prompt("Run one native fixture tool.");
            await session.waitForIdle();
          }
          const transcript = () =>
            manager
              .getBranch()
              .flatMap((row) => {
                if (row.type === "custom_message") return [row.content];
                if (row.type !== "message" || row.message.role !== "toolResult")
                  return [];
                return row.message.content.flatMap((item) =>
                  item.type === "text" ? [item.text] : [],
                );
              })
              .join("\n");
          if (nested) {
            const control = readGoalWorkflowService(
              await loadGoalWorkflowPeerFacet(),
              manager.getSessionId(),
            );
            expect(
              await control.request({
                kind: "pause",
                identity: control.getIdentity()!,
                reason: "Explore handoff",
              }),
            ).toMatchObject({ ok: true });
            if (scenario === "explore-direct-fresh") {
              const leaf = manager.getLeafId();
              await session.extensionRunner.emit({
                type: "session_tree",
                oldLeafId: leaf,
                newLeafId: leaf,
              });
              expect(
                live?.getPolicySnapshot().writeBoundary.denyWrite,
              ).not.toContain(path.join(change, "requirements.md"));
            }
            await session.prompt("/fixture-unfocus");
            await discuss();
            await session.prompt("/goal-focus");
            await session.prompt("/opsx:flow resume wrong-id");
            expect(live?.getProfile()).toBe("opsx-explore");
            if (mode === "direct") {
              const restoring = session.prompt("/opsx:flow resume change-a");
              if (scenario === "explore-direct-fresh") {
                const runner = session.extensionRunner,
                  ui = runner.getUIContext();
                const notices: string[] = [];
                try {
                  await vi.waitFor(() => expect(preparing).toBe(true));
                  runner.setUIContext(
                    { ...ui, notify: (message) => notices.push(message) },
                    "rpc",
                  );
                  const snapshot = control.getSnapshot(),
                    count = calls,
                    leaf = manager.getLeafId();
                  const file = fs
                    .readdirSync(goalDir)
                    .find(
                      (n) => n.startsWith("active_goal_") && n.endsWith(".md"),
                    )!;
                  const record = fs.readFileSync(path.join(goalDir, file));
                  await session.prompt(
                    "Ordinary input while resume is pending",
                  );
                  expect(notices.join(" ")).toContain("/goal-unfocus");
                  expect(calls).toBe(count);
                  expect(manager.getLeafId()).toBe(leaf);
                  expect(control.getSnapshot()).toEqual(snapshot);
                  expect(fs.readFileSync(path.join(goalDir, file))).toEqual(
                    record,
                  );
                } finally {
                  runner.setUIContext(ui, "print");
                  releaseResume();
                }
              }
              await restoring;
              expect(await pendingProbe).toMatchObject({
                block: true,
                reason:
                  scenario === "explore-direct-fresh"
                    ? expect.stringContaining("not confirmed the native audit")
                    : "OpenSpec policy handoff is pending.",
              });
              if (scenario === "explore-direct-changed") {
                expect(control.getIdentity()?.status).toBe("paused");
                expect(live?.getProfile()).toBeUndefined();
                expect(selections.slice(-2)).toEqual(["operator", undefined]);
                return;
              }
              expect(
                control.getIdentity()?.status,
                transcript().slice(-350),
              ).toBe("active");
              expect(live?.getProfile()).toBe("operator");
              expect(
                live?.getPolicySnapshot().writeBoundary.denyWrite,
              ).toContain(path.join(change, "requirements.md"));
              await session.prompt("After resume");
              expect(profile).toBe("operator");
            } else {
              const runner = session.extensionRunner;
              let allow = false;
              runner.setUIContext(
                {
                  ...runner.getUIContext(),
                  confirm: async () => allow,
                  select: async () => KEEP_WORKTREE,
                },
                "rpc",
              );
              await session.prompt("/opsx:flow cancel change-a");
              expect(control.getIdentity()?.status).toBe("paused");
              expect(live?.getProfile()).toBe("opsx-explore");
              allow = true;
              selections.length = 0;
              await session.prompt("/opsx:flow cancel change-a");
              expect(
                control.getIdentity(),
                transcript().slice(-350),
              ).toBeUndefined();
              expect(live?.getProfile()).toBe("operator");
              expect(selections).toEqual(["operator"]);
            }
            expect(errors).toEqual([]);
            return;
          }
          await session.prompt("/fixture-read-only-status");
          expect(calls).toBe(startupCalls);
          expect(errors).toEqual([]);
          await call("set_goal_tasks", {
            tasks: [{ id: "1.1", title: "Implement" }],
          });
          expect(taskStatus?.()).toBe("pending");
          await call("subagent", {});
          expect(transcript()).toContain("Fixture worker result is available.");
          expect(taskStatus?.()).toBe("pending");
          await call("update_goal_task", {
            task_id: "1.1",
            status: "complete",
            evidence: "Verified via the native task tool",
          });
          expect(transcript()).toContain("1.1 complete");
          expect(taskStatus?.()).toBe("complete");
          if (replans) {
            let control = readGoalWorkflowService(
              await loadGoalWorkflowPeerFacet(),
              manager.getSessionId(),
            );
            const storage = { cwd, goalStorageRoot: goalDir };
            const file = changeBaselinePath(storage, goalId);
            const baseline = fs.readFileSync(file);
            const originalEvidence = completedEvidence?.();
            const identity = control.getIdentity()!;
            expect(identity).toMatchObject({ goalId, status: "active" });
            const beforeExplore = control.getSnapshot();
            const beforeExploreCalls = calls;
            await session.prompt(
              "/opsx:flow explore This must not touch the active goal",
            );
            await session.waitForIdle();
            expect(transcript()).toContain(
              "Run /goal-unfocus manually, then retry explore.",
            );
            expect(calls).toBe(beforeExploreCalls);
            expect(control.getSnapshot()).toEqual(beforeExplore);
            expect(
              manager
                .getBranch()
                .some(
                  (row) =>
                    row.type === "custom_message" &&
                    row.customType === "pi-openspec-x/explore-input",
                ),
            ).toBe(false);
            expect(
              await control.request({
                kind: "pause",
                identity,
                reason: "Probe existing native control",
              }),
            ).toMatchObject({
              ok: true,
              identity: { goalId, status: "paused" },
            });
            let runner = session.extensionRunner;
            let ui = runner.getUIContext();
            const select = vi.fn(async (title: string, choices: string[]) => {
              expect(title).toContain("recheck: Recheck amended behavior");
              expect(choices).toEqual([
                "Confirm task list",
                "Keep current tasks",
              ]);
              return "Confirm task list";
            });
            runner.setUIContext({ ...ui, select }, "rpc");
            try {
              await call("set_goal_tasks", {
                tasks: [
                  { id: "1.1", title: "Implement" },
                  { id: "recheck", title: "Recheck amended behavior" },
                ],
                block_completion: true,
              });
            } finally {
              runner.setUIContext(ui, "print");
            }
            expect(select).toHaveBeenCalledOnce();
            expect(transcript()).toContain("Task list set");
            const row = manager
              .getBranch()
              .findLast(
                (entry) =>
                  entry.type === "message" &&
                  entry.message.role === "toolResult" &&
                  entry.message.toolName === "set_goal_tasks",
              );
            expect(row).toMatchObject({
              message: { details: { goal: { id: goalId, status: "paused" } } },
            });
            // Mutation receipts are compact; verify the full persisted task evidence.
            const savedGoal = fs
              .readdirSync(goalDir)
              .filter((name) => /^active_goal_.*\.md$/.test(name))
              .map((name) => parseGoalFile(path.join(goalDir, name)))
              .find((goal) => goal?.id === goalId);
            expect(savedGoal).toMatchObject({
              id: goalId,
              status: "paused",
              taskList: {
                tasks: [
                  expect.objectContaining({
                    id: "1.1",
                    status: "complete",
                    completedAt: expect.any(String),
                    evidence: "Verified via the native task tool",
                  }),
                  expect.objectContaining({
                    id: "recheck",
                    status: "pending",
                  }),
                ],
              },
            });
            expect(control.getSnapshot()?.identity.status).toBe("paused");
            expect(control.getSnapshot()?.objective).toContain(revisionHash);
            expect(fs.readFileSync(file)).toEqual(baseline);
            expect(
              await control.request({
                kind: "resume",
                identity: control.getIdentity()!,
                reason:
                  "Probe explicit resume without changing the old specification",
              }),
            ).toMatchObject({
              ok: true,
              identity: { goalId, status: "active" },
            });
            expect(fs.readFileSync(file)).toEqual(baseline);
            await session.prompt("/fixture-unfocus");
            await session.prompt("/opsx:flow plan change-a -- REFUSED_NOTE");
            expect(transcript()).not.toContain("REFUSED_NOTE");
            expect(transcript()).toContain(
              "Focus the current session's bound implementation",
            );
            expect(records.readBinding(goalId)?.replan).toBeUndefined();
            await session.prompt(`/goal-focus ${goalId}`);
            expect(control.getIdentity()?.goalId).toBe(goalId);
            fs.writeFileSync(scoped, "implementation before replanning\n");
            nativeWorkActive = true;
            const callsBefore = calls;
            fs.cpSync(
              change,
              path.join(cwd, "openspec", "changes", "change-b"),
              { recursive: true },
            );
            await session.prompt("/opsx:flow plan change-b");
            expect(transcript()).toContain(
              "Focus the current session's bound implementation",
            );
            await session.prompt("/opsx:flow plan change-a");
            expect(transcript()).toContain("Subagents work is active");
            expect(calls).toBe(callsBefore);
            expect(records.readBinding(goalId)?.replan).toBeUndefined();
            nativeWorkActive = false;
            fs.renameSync(file, `${file}.preserved`);
            try {
              await session.prompt("/opsx:flow plan change-a");
              expect(transcript()).toContain(
                "Cannot confirm the original Goal-X execution baseline",
              );
              expect(calls).toBe(callsBefore);
              expect(records.readBinding(goalId)?.replan).toBeUndefined();
            } finally {
              fs.renameSync(`${file}.preserved`, file);
            }
            if (scenario === "public-replan-probe") {
              const beforePause = control.getIdentity()!;
              expect(
                (
                  await control.request({
                    kind: "pause",
                    identity: beforePause,
                    reason: "Cold reopen fixture",
                  })
                ).ok,
              ).toBe(true);
              const before = records.readBinding(goalId);
              const beforeCalls = calls;
              await session.prompt("/fixture-unfocus");
              expect(control.getIdentity()).toBeUndefined();
              const persisted = manager.getSessionFile()!;
              await runner.emit({ type: "session_shutdown", reason: "quit" });
              session.dispose();
              manager = sdk.SessionManager.open(
                persisted,
                path.join(cwd, "sessions"),
              );
              session = await openSession();
              runner = session.extensionRunner;
              ui = runner.getUIContext();
              control = readGoalWorkflowService(
                await loadGoalWorkflowPeerFacet(),
                manager.getSessionId(),
              );
              expect(control.getIdentity()).toBeUndefined();
              const designPath = path.join(change, "design.md");
              const designBefore = fs.readFileSync(designPath);
              const foreignProject = fs.mkdtempSync(path.join(cwd, "foreign-"));
              projectRecords(foreignProject).bindGoal(before!);
              const bindingPath = (project: string) =>
                path.join(
                  project,
                  ".pi",
                  "opsx",
                  "bindings",
                  `change-a--${createHash("sha256").update(goalId).digest("hex")}.json`,
                );
              const originalRecord = fs.readFileSync(bindingPath(cwd));
              const foreignRecord = fs.readFileSync(
                bindingPath(foreignProject),
              );
              try {
                fs.writeFileSync(bindingPath(cwd), foreignRecord);
                await session.prompt("/opsx:flow plan change-a");
                expect(transcript()).toContain("Cannot read OpenSpec bindings");
                expect(transcript()).toContain(
                  "foreign OpenSpec project record",
                );
                expect(fs.readFileSync(bindingPath(cwd))).toEqual(
                  foreignRecord,
                );
                expect(fs.readFileSync(designPath)).toEqual(designBefore);
                expect(fs.readFileSync(scoped, "utf8")).toBe(
                  "implementation before replanning\n",
                );
                expect(control.getIdentity()).toBeUndefined();
                expect(calls).toBe(beforeCalls);
                expect(profile).toBe("operator");
              } finally {
                fs.writeFileSync(bindingPath(cwd), originalRecord);
              }
              const readFile = mutableFs.readFileSync;
              const unreadable = vi
                .spyOn(mutableFs, "readFileSync")
                .mockImplementation((...args) => {
                  if (
                    typeof args[0] === "string" &&
                    path.dirname(args[0]) === goalDir &&
                    path.basename(args[0]).startsWith("active_goal_") &&
                    args[0].endsWith(`_${goalId}.md`)
                  )
                    throw Object.assign(
                      new Error(
                        "fixture: EACCES reading the native Goal-X goal",
                      ),
                      { code: "EACCES" },
                    );
                  return Reflect.apply(readFile, mutableFs, args);
                });
              syncBuiltinESMExports();
              try {
                await session.prompt("/opsx:flow plan change-a");
                expect(transcript()).toContain(
                  "Cannot verify open Goal-X bindings: Error: fixture: EACCES",
                );
                expect(control.getIdentity()).toBeUndefined();
                expect(records.readBinding(goalId)).toEqual(before);
                expect(calls).toBe(beforeCalls);
                expect(profile).toBe("operator");
                expect(fs.readFileSync(designPath)).toEqual(designBefore);
              } finally {
                unreadable.mockRestore();
                syncBuiltinESMExports();
              }
              await session.prompt("/opsx:flow plan change-a");
              expect(transcript()).toContain(
                "Focus the existing OpenSpec goal for this change before replanning",
              );
              expect(control.getIdentity()).toBeUndefined();
              expect(records.readBinding(goalId)).toEqual(before);
              expect(calls).toBe(beforeCalls);
              expect(profile).toBe("operator");
              expect(fs.readFileSync(designPath)).toEqual(designBefore);
              await session.prompt(`/goal-focus ${goalId}`);
              expect(control.getIdentity()?.goalId).toBe(goalId);
              await session.prompt("/opsx:flow plan change-a");
              expect(transcript()).toContain(
                "Restore the bound implementation before requesting replanning",
              );
              expect(records.readBinding(goalId)).toEqual(before);
              expect(calls).toBe(beforeCalls);
              expect(profile).toBe("operator");
              expect(fs.readFileSync(file)).toEqual(baseline);
              expect(control.getIdentity()?.status).toBe("paused");
              const foreignSession = records.beginReplan(
                before!,
                "different-session",
              );
              try {
                await session.prompt("/opsx:flow plan change-a");
                await session.prompt("/opsx:flow implement --direct change-a");
                const refusals =
                  transcript().split(
                    "Reopen the session that began replanning this goal.",
                  ).length - 1;
                expect(refusals).toBe(2);
                expect(records.readBinding(goalId)).toEqual(foreignSession);
                expect(control.getIdentity()).toMatchObject({
                  goalId,
                  status: "paused",
                });
                expect(calls).toBe(beforeCalls);
                expect(profile).toBe("operator");
                expect(fs.readFileSync(designPath)).toEqual(designBefore);
                expect(fs.readFileSync(file)).toEqual(baseline);
              } finally {
                fs.writeFileSync(bindingPath(cwd), originalRecord);
              }
              const priorSteps = transcript().split(applyCommand).length;
              const originalResume = await control.request({
                kind: "resume",
                identity: control.getIdentity()!,
                reason: "Resume the original binding after the cold refusal",
              });
              expect(
                originalResume,
                JSON.stringify(originalResume),
              ).toMatchObject({ ok: true });
              expect(transcript().split(applyCommand)).toHaveLength(priorSteps);
              expect(control.getIdentity()?.status).toBe("active");
            }
            if (mode === "direct") {
              expect(
                await control.request({
                  kind: "pause",
                  identity: control.getIdentity()!,
                  reason:
                    "Prepare a native tweak confirmation against the paused target",
                }),
              ).toMatchObject({
                ok: true,
                identity: { goalId, status: "paused" },
              });
              if (scenario === "public-replan-probe") {
                const initial = control.getSnapshot()!;
                const attemptTweak = async (objective: string) => {
                  const select = vi.fn(
                    async (_title: string, choices: string[]) => choices[0]!,
                  );
                  runner.setUIContext(
                    {
                      ...ui,
                      async custom() {
                        throw new Error("Use native select fallback");
                      },
                      select,
                    },
                    "rpc",
                  );
                  nextRequest = {
                    name: "propose_goal_draft",
                    arguments: { objective },
                  };
                  try {
                    await session.prompt(
                      "/goal-tweak Refine the implementation notes",
                    );
                    await session.waitForIdle();
                  } finally {
                    runner.setUIContext(ui, "print");
                  }
                  expect(select).toHaveBeenCalledOnce();
                };
                await attemptTweak(
                  "An ordinary-looking objective for the same goal",
                );
                expect(transcript()).toContain(
                  "Native tweak must preserve the four-line OpenSpec goal identity header",
                );
                expect(control.getSnapshot()?.objective).toBe(
                  initial.objective,
                );
                expect(control.getIdentity()).toMatchObject({
                  goalId,
                  status: "paused",
                });
                await session.prompt("/goal-cancel");
                const updated =
                  initial.objective.split("\n").slice(0, 4).join("\n") +
                  "\nUpdated implementation notes.";
                await attemptTweak(updated);
                expect(control.getSnapshot()?.objective).toBe(updated);
                expect(control.getIdentity()?.goalId).toBe(goalId);
                if (control.getIdentity()?.status === "active") {
                  const pausedAgain = await control.request({
                    kind: "pause",
                    identity: control.getIdentity()!,
                    reason: "Resume the paused regression fixture",
                  });
                  expect(pausedAgain.ok).toBe(true);
                }
              }
              const beforeTweak = control.getSnapshot();
              const beforeTasks = readTasks?.();
              expect(beforeTasks).toBeDefined();
              const selectTweak = vi.fn(
                async (title: string, choices: string[]) => {
                  expect(title).toContain("Goal tweak confirmation");
                  const original = records.readBinding(goalId)!;
                  expect(original.replan).toBeUndefined();
                  // This project-record boundary can change while another host
                  // is presenting its native confirmation. No goal mutation yet.
                  records.beginReplan(original, manager.getSessionId());
                  return choices[0];
                },
              );
              runner.setUIContext(
                {
                  ...ui,
                  async custom() {
                    throw new Error("Use native select fallback");
                  },
                  select: selectTweak,
                },
                "rpc",
              );
              nextRequest = {
                name: "propose_goal_draft",
                arguments: { objective: "Do not commit this native tweak" },
              };
              try {
                await session.prompt(
                  "/goal-tweak Change objective while paused",
                );
                await session.waitForIdle();
              } finally {
                runner.setUIContext(ui, "print");
              }
              expect(selectTweak).toHaveBeenCalledOnce();
              expect(transcript()).toContain(
                "This OpenSpec goal is paused for replanning",
              );
              // Native turn accounting can advance the record revision. The
              // refused tweak cannot change the objective, tasks or lifecycle.
              const afterTweak = control.getSnapshot();
              expect(afterTweak).toMatchObject({
                objective: beforeTweak!.objective,
                identity: {
                  goalId,
                  status: "paused",
                  focusRevision: beforeTweak!.identity.focusRevision,
                },
              });
              expect(readTasks?.()).toEqual(beforeTasks);
              await session.prompt("/goal-cancel"); // Only the uncommitted tweak draft.
            }
            planningReplan = true;
            const callsBeforePolicyRefusal = calls;
            if (mode === "agent") {
              refuseRestore = true;
              await session.prompt("/opsx:flow plan change-a");
              expect(transcript()).toContain(
                "The old implementation policy could not be released",
              );
              expect(control.getIdentity()?.status).toBe("paused");
              expect(profile).toBe("opsx-agent");
              expect(shouldDefer?.(goalId)).toBe(true);
              expect(calls).toBe(callsBeforePolicyRefusal);
              refuseRestore = false;
            }
            refusePlanner = true;
            await session.prompt("/opsx:flow plan change-a");
            await session.waitForIdle();
            expect(transcript()).toContain("no confirmed filesystem isolation");
            expect(control.getIdentity()?.status).toBe("paused");
            expect(profile).toBe("operator");
            expect(shouldDefer?.(goalId)).toBe(true);
            refusePlanner = false;
            await session.prompt("/opsx:flow plan change-a -- REPLAN_NOTE");
            await session.waitForIdle();
            expect(firstReplanInput.split("REPLAN_NOTE").at(-1)).toContain(
              "openspec instructions <artifact> --change change-a --json",
            );
            expect(firstReplanInput.split("REPLAN_NOTE")).toHaveLength(2);
            expect(profile).toBe("opsx-planner");
            expect(control.getIdentity()).toMatchObject({
              goalId,
              status: "paused",
            });
            expect(records.readBinding(goalId)?.replan?.sessionId).toBe(
              manager.getSessionId(),
            );
            fixtureVeto = false;
            expect(shouldDefer?.(goalId)).toBe(true);
            const resumed = await control.request({
              kind: "resume",
              identity: control.getIdentity()!,
              reason: "Do not bypass replan",
            });
            expect(resumed.ok).toBe(false);
            await call("update_goal", { status: "complete" });
            expect(transcript()).toContain(
              "Restore the bound implementation before requesting completion.",
            );
            expect(auditResults).toEqual([]);
            if (scenario === "public-replan-probe") {
              const before = records.readBinding(goalId);
              const beforeCalls = calls;
              const priorProfile = profile;
              const other = path.join(cwd, "other-project");
              fs.mkdirSync(path.join(other, ".pi"), { recursive: true });
              fs.mkdirSync(path.join(other, "sessions"));
              fs.writeFileSync(
                path.join(other, ".pi/pi-goal-x-settings.json"),
                JSON.stringify({
                  goalsRoot: goalDir,
                  maxAutonomousRuns: 5,
                  autoSelectSingleGoal: false,
                }),
              );
              expect(projectRecords(other).hasBindings()).toBe(false);
              const otherManager = sdk.SessionManager.create(
                other,
                path.join(other, "sessions"),
              );
              const ownerFixture = {
                shouldDefer,
                taskStatus,
                readTasks,
                completedEvidence,
              };
              const otherSession = await openSession(other, otherManager);
              try {
                await otherSession.prompt(`/goal-focus ${goalId}`);
                const otherControl = readGoalWorkflowService(
                  await loadGoalWorkflowPeerFacet(),
                  otherManager.getSessionId(),
                );
                expect(otherControl.getIdentity()).toMatchObject({
                  goalId,
                  status: "paused",
                });
                expect(shouldDefer?.(goalId)).toBe(true);
                const notify = vi.fn();
                otherSession.extensionRunner.setUIContext(
                  { ...otherSession.extensionRunner.getUIContext(), notify },
                  "rpc",
                );
                await otherSession.prompt("/goal-resume");
                expect(notify.mock.calls.flat().join(" ")).toContain(
                  "binding is missing in this project",
                );
                expect(otherControl.getIdentity()).toMatchObject({
                  goalId,
                  status: "paused",
                });
                expect(projectRecords(other).hasBindings()).toBe(false);
                expect(records.readBinding(goalId)).toEqual(before);
                expect(calls).toBe(beforeCalls);
                expect(profile).toBe(priorProfile);
                nextRequest = {
                  name: "update_goal",
                  arguments: { status: "complete" },
                };
                await otherSession.prompt("Run one native fixture tool.");
                await otherSession.waitForIdle();
                const completion = otherManager
                  .getBranch()
                  .findLast(
                    (row) =>
                      row.type === "message" &&
                      row.message.role === "toolResult" &&
                      row.message.toolName === "update_goal",
                  );
                expect(completion?.type).toBe("message");
                expect(JSON.stringify(completion)).toContain(
                  "binding is missing in this project",
                );
                expect(otherControl.getIdentity()).toMatchObject({
                  goalId,
                  status: "paused",
                });
                expect(auditResults).toEqual([]);
              } finally {
                await otherSession.extensionRunner.emit({
                  type: "session_shutdown",
                  reason: "quit",
                });
                otherSession.dispose();
                ({ shouldDefer, taskStatus, readTasks, completedEvidence } =
                  ownerFixture);
              }
              await session.prompt(`/goal-focus ${goalId}`);
            }
            const originalTasks = readTasks?.();
            await call("set_goal_tasks", {
              tasks: [{ id: "replacement", title: "Drop original history" }],
              block_completion: false,
            });
            expect(transcript()).toContain(
              "its history cannot be edited during handoff",
            );
            expect(readTasks?.()).toEqual(originalTasks);
            expect(fs.readFileSync(file)).toEqual(baseline);
            const originalArtifacts = ["design.md", "tasks.md"].map((name) => {
              const filename = path.join(change, name);
              return { filename, original: fs.readFileSync(filename) };
            });
            fs.appendFileSync(
              path.join(change, "design.md"),
              "\nRevised design.\n",
            );
            fs.appendFileSync(
              path.join(change, "tasks.md"),
              "- [ ] 1.2 Follow the new design\n",
            );
            const previousBinding = records.readBinding(goalId);
            const implicitImplement = "/opsx:flow implement";
            const beforeUnreviewed = calls;
            const branchBeforeUnreviewed = manager.getLeafId();
            const stderr = vi
              .spyOn(process.stderr, "write")
              .mockReturnValue(true);
            runner.setUIContext(undefined, "print");
            expect(runner.hasUI()).toBe(false);
            try {
              await session.prompt(implicitImplement);
              expect(stderr).toHaveBeenCalledWith(
                "OpenSpec implement: change-a\n",
              );
              expect(stderr).toHaveBeenLastCalledWith(
                expect.stringContaining("no confirmed independent OKAY"),
              );
            } finally {
              runner.setUIContext(ui, "print");
              stderr.mockRestore();
            }
            expect(calls).toBe(beforeUnreviewed);
            expect(manager.getLeafId()).toBe(branchBeforeUnreviewed);
            expect(records.readBinding(goalId)).toEqual(previousBinding);
            finalAuditRevision = readPlanRevision(cwd, "change-a").revisionHash;
            records.writeReview({
              changeId: "change-a",
              revisionHash: finalAuditRevision,
              verdict: "OKAY",
              source: {
                requestId: "review-request-new",
                ownerRunId: "review-owner",
                nodeId: "review-node",
                runId: "review-run-new",
              },
              ...(mode === "agent" ? { scope: "delegation" } : {}),
            });
            await session.prompt(
              `/opsx:flow implement --${mode === "agent" ? "direct" : "agent"}`,
            );
            expect(transcript()).toContain(
              "same change and implementation mode",
            );
            expect(records.readBinding(goalId)).toEqual(previousBinding);
            await session.prompt(implicitImplement);
            expect(transcript()).toContain(
              "Independent review does not cover this replan",
            );
            expect(records.readBinding(goalId)).toEqual(previousBinding);
            if (mode === "agent") {
              records.writeReview({
                changeId: "change-a",
                revisionHash: finalAuditRevision,
                verdict: "OKAY",
                replanId: previousBinding!.replan!.id,
                source: {
                  requestId: "req-no-scope",
                  ownerRunId: "owner",
                  nodeId: "node",
                  runId: "run",
                },
              });
              await session.prompt(implicitImplement);
              expect(transcript()).toContain(
                "No current OKAY covering delegation",
              );
              expect(records.readBinding(goalId)).toEqual(previousBinding);
              await session.prompt("/opsx:flow plan --agent change-a");
              await session.waitForIdle();
            }
            await call("opsx_review_spec", { kind: "review" });
            expect(
              records.readReview("change-a", finalAuditRevision),
            ).toMatchObject({
              replanId: previousBinding?.replan?.id,
              source: { runId: "fixture-replan-review" },
            });
            if (mode === "direct") {
              const beforeReload = calls;
              const persistedSession = manager.getSessionFile();
              expect(persistedSession).toBeTruthy();
              await runner.emit({ type: "session_shutdown", reason: "quit" });
              session.dispose();
              manager = sdk.SessionManager.open(
                persistedSession!,
                path.join(cwd, "sessions"),
              );
              session = await openSession();
              runner = session.extensionRunner;
              ui = runner.getUIContext();
              control = readGoalWorkflowService(
                await loadGoalWorkflowPeerFacet(),
                manager.getSessionId(),
              );
              expect(control.getIdentity()).toMatchObject({
                goalId,
                status: "paused",
              });
              expect(records.readBinding(goalId)).toEqual(previousBinding);
              expect(shouldDefer?.(goalId)).toBe(true);
              const revisedArtifacts = originalArtifacts.map(({ filename }) =>
                fs.readFileSync(filename),
              );
              try {
                for (const { filename, original } of originalArtifacts)
                  fs.writeFileSync(filename, original);
                expect(readPlanRevision(cwd, "change-a").revisionHash).toBe(
                  revisionHash,
                );
                await session.prompt("/goal-resume");
                expect(control.getIdentity()?.status).toBe("paused");
              } finally {
                for (const [i, { filename }] of originalArtifacts.entries())
                  fs.writeFileSync(filename, revisedArtifacts[i]!);
              }
              await session.prompt("/goal-resume");
              expect(control.getIdentity()?.status).toBe("paused");
              expect(records.readBinding(goalId)).toEqual(previousBinding);
              expect(calls).toBe(beforeReload);
              expect(profile).toBe("operator");
            }
            fixtureVeto = true;
            planningReplan = false;
            const approvedDesign = fs.readFileSync(
              path.join(change, "design.md"),
            );
            const beforeConfirm = control.getSnapshot();
            let callsAtConfirmation = calls;
            const revise = async (
              selectRevision: (title: string) => Promise<string>,
              command = implicitImplement,
            ) => {
              runner.setUIContext({ ...ui, select: selectRevision }, "rpc");
              try {
                await session.prompt(command);
              } finally {
                runner.setUIContext(ui, "print");
              }
            };
            await revise(async () => {
              fs.appendFileSync(
                path.join(change, "design.md"),
                "Changed during confirmation.\n",
              );
              return "Confirm task list";
            });
            expect(control.getSnapshot()).toEqual(beforeConfirm);
            expect(records.readBinding(goalId)).toEqual(previousBinding);
            expect(calls).toBe(callsAtConfirmation);
            fs.writeFileSync(path.join(change, "design.md"), approvedDesign);
            const confirmRevision = vi.fn(async (title: string) => {
              expect(title).toContain(finalAuditRevision);
              expect(title).toContain("Follow the new design");
              expect(title).toContain(
                "old goal will be archived without rollback",
              );
              return "Confirm task list";
            });
            if (mode === "agent") {
              refuseAgent = true;
              await revise(confirmRevision);
              expect(confirmRevision).not.toHaveBeenCalled();
              expect(control.getSnapshot()).toMatchObject({
                identity: { goalId, status: "paused" },
                objective: expect.stringContaining(revisionHash),
              });
              expect(records.readBinding(goalId)).toEqual(previousBinding);
              expect(calls).toBe(callsAtConfirmation);
              expect(shouldDefer?.(goalId)).toBe(true);
              expect(
                (
                  await control.request({
                    kind: "resume",
                    identity: control.getIdentity()!,
                    reason: "Half-commit must stay paused",
                  })
                ).ok,
              ).toBe(false);
              refuseAgent = false;
              confirmRevision.mockClear();
            }
            let interruptedSuccessor: string | undefined;
            if (scenario === "public-replan-probe") {
              const fsyncOriginal = mutableFs.fsyncSync;
              const archiveDirectory = path.join(goalDir, "archived");
              let archiveSyncFailures = 0;
              const interruptArchive = async (command?: string) => {
                const fault = vi
                  .spyOn(mutableFs, "fsyncSync")
                  .mockImplementation((fd) => {
                    if (
                      fs.fstatSync(fd).isDirectory() &&
                      fs.realpathSync(`/proc/self/fd/${fd}`) ===
                        archiveDirectory
                    ) {
                      archiveSyncFailures++;
                      throw new Error(
                        "Injected source archive directory sync failure",
                      );
                    }
                    fsyncOriginal(fd);
                  });
                syncBuiltinESMExports();
                try {
                  await revise(confirmRevision, command);
                } finally {
                  fault.mockRestore();
                  syncBuiltinESMExports();
                }
              };
              await interruptArchive();
              expect(confirmRevision).toHaveBeenCalledOnce();
              expect(transcript()).toContain(
                "Injected source archive directory sync failure",
              );
              expect(archiveSyncFailures).toBe(1);
              expect(control.getIdentity()).toBeUndefined();
              expect(calls).toBe(callsAtConfirmation);
              interruptedSuccessor =
                records.readBinding(goalId)?.replan?.successorId;
              expect(interruptedSuccessor).toMatch(/^successor-/);
              expect(
                records.readBinding(interruptedSuccessor!)?.successor?.ready,
              ).toBe(false);
              expect(shouldDefer?.(interruptedSuccessor!)).toBe(true);
              const reopenHandoff = async () => {
                const persistedSession = manager.getSessionFile()!;
                await runner.emit({ type: "session_shutdown", reason: "quit" });
                session.dispose();
                manager = sdk.SessionManager.open(
                  persistedSession,
                  path.join(cwd, "sessions"),
                );
                session = await openSession();
                runner = session.extensionRunner;
                ui = runner.getUIContext();
                control = readGoalWorkflowService(
                  await loadGoalWorkflowPeerFacet(),
                  manager.getSessionId(),
                );
                expect(calls).toBe(callsAtConfirmation);
              };
              await reopenHandoff();
              expect(
                records.readBinding(interruptedSuccessor!)?.successor?.ready,
              ).toBe(false);
              const editedDesign = path.join(change, "design.md");
              fs.appendFileSync(
                editedDesign,
                "\nChanged after the successor was prepared.\n",
              );
              const recoveryHint =
                "Restore the planning artifacts to the prepared successor's reviewed version, then run /opsx:flow implement change-a again in the original session.";
              try {
                await session.prompt("/opsx:flow plan change-a");
                expect(transcript()).toContain(
                  `A successor is already prepared. ${recoveryHint}`,
                );
                await session.prompt("/opsx:flow implement change-a");
                expect(transcript()).toContain(
                  `The current specification no longer matches the prepared successor. ${recoveryHint}`,
                );
                expect(
                  records.findPendingReplan("change-a")?.replan?.successorId,
                ).toBe(interruptedSuccessor);
                expect(control.getIdentity()).toBeUndefined();
                expect(calls).toBe(callsAtConfirmation);
              } finally {
                fs.writeFileSync(editedDesign, approvedDesign);
              }
              // Cold recovery without focus still requires an explicit choice of change.
              confirmRevision.mockClear();
              await interruptArchive(implement);
              expect(confirmRevision).not.toHaveBeenCalled();
              expect(archiveSyncFailures).toBe(2);
              expect(control.getIdentity()).toBeUndefined();
              expect(
                records.readBinding(interruptedSuccessor!)?.successor?.ready,
              ).toBe(false);
              expect(calls).toBe(callsAtConfirmation);
              expect(transcript()).not.toContain("and started successor");
              confirmRevision.mockClear();
              fillSuccessorGuardSlots = true;
              try {
                await revise(confirmRevision, implement);
                expect(fixtureGuards).toHaveLength(32);
              } finally {
                fillSuccessorGuardSlots = false;
                for (const dispose of fixtureGuards.splice(0)) dispose();
              }
              expect(control.getIdentity()).toMatchObject({
                goalId: interruptedSuccessor,
                status: "paused",
              });
              expect(shouldDefer?.(interruptedSuccessor!)).toBe(true);
              expect(
                records.readBinding(interruptedSuccessor!)?.successor?.ready,
              ).toBe(false);
              expect(calls).toBe(callsAtConfirmation);
              expect(profile).toBe("operator");
              expect(transcript()).not.toContain("and started successor");
              await call("update_goal", { status: "complete" });
              expect(transcript()).toContain(
                "OpenSpec has not confirmed the native audit for this goal",
              );
              expect(control.getIdentity()).toMatchObject({
                goalId: interruptedSuccessor,
                status: "paused",
              });
              expect(auditResults).toEqual([]);
              callsAtConfirmation = calls;
              const fsync = mutableFs.fsyncSync;
              for (const failingSync of [1, 2]) {
                const bindingDir = path.join(cwd, ".pi", "opsx", "bindings");
                let bindingDirectorySyncs = 0;
                let injected = false;
                const reason = `Injected binding directory sync failure ${failingSync}`;
                const fault = vi
                  .spyOn(mutableFs, "fsyncSync")
                  .mockImplementation((fd) => {
                    if (
                      fs.fstatSync(fd).isDirectory() &&
                      fs.realpathSync(`/proc/self/fd/${fd}`) === bindingDir &&
                      ++bindingDirectorySyncs === failingSync
                    ) {
                      injected = true;
                      throw new Error(reason);
                    }
                    fsync(fd);
                  });
                syncBuiltinESMExports();
                try {
                  await revise(confirmRevision);
                } finally {
                  fault.mockRestore();
                  syncBuiltinESMExports();
                }
                expect(injected).toBe(true);
                expect(transcript()).toContain(reason);
                expect(transcript()).not.toContain("and started successor");
                expect(control.getIdentity()).toMatchObject({
                  goalId: interruptedSuccessor,
                  status: "paused",
                });
                expect(
                  projectRecords(cwd).findPendingReplan("change-a")?.replan
                    ?.successorId,
                ).toBe(interruptedSuccessor);
                expect(
                  records.readBinding(interruptedSuccessor!)?.successor?.ready,
                ).toBe(false);
                expect(calls).toBe(callsAtConfirmation);
                expect(profile).toBe("operator");
                await reopenHandoff();
                const heldIdentity = control.getIdentity()!;
                expect(heldIdentity.goalId).toBe(interruptedSuccessor);
                expect(
                  (
                    await control.request({
                      kind: "resume",
                      identity: heldIdentity,
                      reason: "Unacknowledged successor must not resume",
                    })
                  ).ok,
                ).toBe(false);
                expect(shouldDefer?.(interruptedSuccessor!)).toBe(true);
                expect(calls).toBe(callsAtConfirmation);
              }
              await call("update_goal", { status: "complete" });
              expect(control.getIdentity()).toMatchObject({
                goalId: interruptedSuccessor,
                status: "paused",
              });
              expect(auditResults).toEqual([]);
            }
            expect(transcript().split(applyCommand)).toHaveLength(2);
            captureSuccessor = true;
            await revise(confirmRevision);
            expect(confirmRevision).toHaveBeenCalledTimes(
              interruptedSuccessor ? 0 : 1,
            );
            await session.waitForIdle();
            expect(transcript()).toContain(
              "archived the original goal without rollback and started successor",
            );
            if (!successorInput)
              await session.prompt("Inspect the successor context.");
            const execution = successorInput.slice(
              successorInput.lastIndexOf(applyCommand),
            );
            expect(successorInput.split(applyCommand)).toHaveLength(3);
            expect(execution).toContain(
              mode === "agent"
                ? "Pass applicable apply constraints"
                : "Implement and verify directly",
            );
            expect(execution).not.toContain("Create exactly one native goal");
            const next = control.getIdentity();
            expect(next?.status).toBe("active");
            expect(next?.goalId).not.toBe(goalId);
            const nextId = next!.goalId;
            if (interruptedSuccessor) expect(nextId).toBe(interruptedSuccessor);
            fixtureGoals.push(nextId);
            expect(control.getSnapshot()?.objective).toContain(
              finalAuditRevision,
            );
            expect(control.getSnapshot()?.objective).not.toContain(
              revisionHash,
            );
            expect(records.readBinding(nextId)).toEqual({
              goalId: nextId,
              changeId: "change-a",
              revisionHash: finalAuditRevision,
              mode,
              successor: {
                sourceId: goalId,
                handoffId: previousBinding!.replan!.id,
                ready: true,
              },
            });
            expect(records.readBinding(goalId)?.replan?.successorId).toBe(
              nextId,
            );
            expect(records.findPendingReplan("change-a")).toBeUndefined();
            expect(taskStatus?.()).toBe("pending");
            expect(completedEvidence?.()?.evidence).toBeUndefined();
            const archiveDir = path.join(goalDir, "archived");
            const archived = fs
              .readdirSync(archiveDir)
              .map((name) => parseGoalFile(path.join(archiveDir, name)))
              .find((goal) => goal?.id === goalId);
            expect(archived).toMatchObject({
              id: goalId,
              status: "paused",
              taskList: {
                tasks: [
                  expect.objectContaining({
                    id: "1.1",
                    status: "complete",
                    ...originalEvidence,
                  }),
                  expect.objectContaining({ id: "recheck", status: "pending" }),
                ],
              },
            });
            expect(fs.existsSync(file)).toBe(false);
            expect(
              JSON.parse(
                fs.readFileSync(changeBaselinePath(storage, nextId), "utf8"),
              ),
            ).toEqual({
              ...JSON.parse(baseline.toString()),
              goalId: nextId,
            });
            expect(fs.readFileSync(scoped, "utf8")).toBe(
              "implementation before replanning\n",
            );
            fs.writeFileSync(
              path.join(cwd, "final-scope.txt"),
              "implementation after replanning\n",
            );
            if (scenario === "rollback-replan-probe") {
              const confirm = vi.fn(
                async (_title: string, _body: string) => true,
              );
              const select = vi.fn(async () => ROLLBACK_WORKTREE);
              const git = (...args: string[]) =>
                execFileSync("git", args, { cwd, encoding: "utf8" });
              const head = git("rev-parse", "HEAD");
              const index = git("ls-files", "--stage");
              runner.setUIContext({ ...ui, confirm, select }, "rpc");
              try {
                await session.prompt("/opsx:flow cancel change-a");
              } finally {
                runner.setUIContext(ui, "print");
              }
              expect(
                confirm.mock.calls.map(([title, body]) => [title, body]),
              ).toContainEqual([
                "Roll back both implementations?",
                expect.stringContaining("both before and after replanning"),
              ]);
              expect(transcript()).toContain("were backed up and rolled back");
              expect(fs.readFileSync(scoped, "utf8")).toBe("original\n");
              expect(
                fs.readFileSync(path.join(cwd, "final-scope.txt"), "utf8"),
              ).toBe("original\n");
              expect(
                fs.readFileSync(path.join(cwd, "preexisting.txt"), "utf8"),
              ).toBe("preexisting edit\n");
              expect(git("rev-parse", "HEAD")).toBe(head);
              expect(git("ls-files", "--stage")).toBe(index);
              expect(control.getIdentity()).toBeUndefined();
              const backups = fs
                .readdirSync(archiveDir, { withFileTypes: true })
                .filter(
                  (item) =>
                    item.isDirectory() &&
                    fs.existsSync(
                      path.join(archiveDir, item.name, "manifest.json"),
                    ),
                );
              expect(backups).toHaveLength(1);
              return;
            }
            for (const task_id of ["1.1", "1.2"]) {
              await call("update_goal_task", {
                task_id,
                status: "complete",
                evidence: "Verified against the revised work",
              });
            }
            await call("update_goal", { status: "complete" });
            expect(auditResults).toEqual(["disapproved"]);
            await call("update_goal", { status: "complete" });
            expect(auditResults).toEqual(["disapproved", "approved"]);
            expect(transcript()).toContain(
              "You may archive the OpenSpec change",
            );
            return;
          }
          const realOverride = getGoalAuditorOverride(goalId);
          if (!realOverride)
            throw new Error("The actual auditor override is absent");
          setGoalAuditorOverride(goalId, { ...realOverride, disabled: true });
          if (scenario === "unresumed") {
            const leaf = manager.getLeafId();
            if (!leaf)
              throw new Error("Expected a persisted bound goal branch");
            manager.appendCustomEntry("fixture-navigation-marker", {});
            await session.navigateTree(leaf, { summarize: false });
            fixtureVeto = false;
            expect(shouldDefer?.(goalId)).toBe(true);
            const record = path.join(
              cwd,
              ".pi",
              "opsx",
              "bindings",
              `change-a--${createHash("sha256").update(goalId).digest("hex")}.json`,
            );
            const before = fs.readFileSync(record);
            try {
              fs.writeFileSync(record, "invalid binding record\n");
              expect(shouldDefer?.(goalId)).toBe(true);
            } finally {
              fs.writeFileSync(record, before);
            }
            expect(shouldDefer?.("ordinary-unbound-goal")).toBe(false);
            const beforePlan = calls;
            const confirmedBinding = records.readBinding(goalId);
            await session.prompt("/opsx:flow plan change-a");
            await session.waitForIdle();
            expect(transcript()).toContain(
              "Restore the bound implementation before requesting replanning.",
            );
            expect(calls).toBe(beforePlan);
            expect(records.readBinding(goalId)).toEqual(confirmedBinding);
            await call("update_goal", { status: "complete" });
            expect(transcript()).toContain(
              "Restore the bound implementation before requesting completion.",
            );
            expect(auditResults).toEqual([]);
            expect(transcript()).not.toContain(
              "You may archive the OpenSpec change",
            );
            return;
          }
          await call("update_goal", { status: "complete" });
          expect(auditResults).toEqual([]);
          expect(transcript()).toContain("skipping audit cannot complete it");
          expect(transcript()).not.toContain(
            "You may archive the OpenSpec change",
          );
          setGoalAuditorOverride(goalId, { ...realOverride, disabled: false });
          fs.writeFileSync(scoped, "changed during implementation\n");
          await call("update_goal", { status: "complete" });
          expect(auditResults).toEqual(["disapproved"]);
          expect(transcript()).not.toContain(
            "You may archive the OpenSpec change",
          );
          fs.writeFileSync(scoped, "fixed after native disapproval\n");
          await call("update_goal", { status: "complete" });
          expect(auditResults).toEqual(["disapproved", "approved"]);
          expect(transcript()).toContain("You may archive the OpenSpec change");
          if (scenario === "agent")
            expect(transcript()).toContain(
              "Optional post-delivery self-check:",
            );
          else
            expect(transcript()).not.toContain(
              "Optional post-delivery self-check:",
            );
          expect(profile).toBe("operator");
          expect(lifecycle).toEqual([
            expect.objectContaining({
              type: "implement_started",
              change: "change-a",
              mode,
            }),
            expect.objectContaining({
              type: "mode_exited",
              change: "change-a",
              mode,
            }),
          ]);
          completed = true;
          await call("create_goal", { objective: "An unrelated native goal" });
          const lastNativeFocus = manager
            .getBranch()
            .findLast(
              (row) =>
                row.type === "custom" && row.customType === "pi-goal-focus",
            );
          const control =
            lastNativeFocus?.type === "custom"
              ? (lastNativeFocus.data as { focusedGoalId: string })
              : undefined;
          if (!control) throw new Error("No normal-goal control");
          fixtureGoals.push(control.focusedGoalId);
          expect(control.focusedGoalId).not.toBe(goalId);
          expect(records.readBinding(control.focusedGoalId)).toBeUndefined();
          setGoalAuditorOverride(control.focusedGoalId, { disabled: true });
          const archivedBefore = transcript().match(
            /You may archive the OpenSpec change/g,
          )?.length;
          await call("update_goal", { status: "complete" });
          const nativeCompletion = manager
            .getBranch()
            .findLast(
              (row) =>
                row.type === "message" &&
                row.message.role === "toolResult" &&
                row.message.toolName === "update_goal",
            );
          expect(nativeCompletion).toMatchObject({
            message: {
              details: {
                goal: { id: control.focusedGoalId, status: "complete" },
              },
            },
          });
          expect(
            transcript().match(/You may archive the OpenSpec change/g)?.length,
          ).toBe(archivedBefore);
        }
      } finally {
        await session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
        session.dispose();
        await modelRuntime.settleCredentialWrites();
        if (!nested) expect(profile).toBe("operator");
      }
    } finally {
      if (nested) vi.unstubAllEnvs();
      for (const id of fixtureGoals) clearGoalAuditorOverride(id);
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
  25_000,
);

test("review and gap tool usage survive Pi host execution and session reopening", async () => {
  const cwd = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "opsx-usage-host-")),
  );
  try {
    const changeId = "usage-change";
    const change = path.join(cwd, "openspec", "changes", changeId);
    fs.mkdirSync(path.join(change, "specs"), { recursive: true });
    for (const f of [
      "proposal.md",
      "requirements.md",
      "design.md",
      "tasks.md",
      "specs/test.md",
    ])
      fs.writeFileSync(path.join(change, f), `${f}\n`);
    const agentDir = path.join(cwd, "agent");
    fs.mkdirSync(agentDir);
    const manager = sdk.SessionManager.create(cwd, path.join(cwd, "sessions"));
    const runtime = await sdk.ModelRuntime.create({
      refreshOnCreate: false,
      allowModelNetwork: false,
      authPath: path.join(agentDir, "auth.json"),
      modelsPath: null,
      modelsStorePath: path.join(agentDir, "models.json"),
    });
    let calls = 0;
    runtime.registerProvider("usage-fixture", {
      api: "usage-fixture",
      apiKey: "fixture",
      baseUrl: "http://127.0.0.1:1/unused",
      models: [
        {
          id: "local",
          name: "Fixture",
          reasoning: false,
          api: "usage-fixture",
          input: ["text"],
          output: ["text" as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 64000,
          maxTokens: 512,
        },
      ],
      streamSimple(model) {
        const kind = ["gap", "review"][calls++];
        const message: AssistantMessage = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: kind
            ? [
                {
                  type: "toolCall",
                  id: `call-${kind}`,
                  name: "opsx_review_spec",
                  arguments: { kind },
                },
              ]
            : [{ type: "text", text: "done" }],
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: kind ? "toolUse" : "stop",
          timestamp: Date.now(),
        };
        const stream = createAssistantMessageEventStream();
        stream.push({
          type: "done",
          reason: message.stopReason as "toolUse" | "stop",
          message,
        });
        stream.end(message);
        return stream;
      },
    });
    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        (pi) => {
          registerNativePlanReviewTool(pi, {
            planning: () => ({
              changeId,
              project: cwd,
              mode: "plan",
              token: "fixture",
              assertCurrent() {},
            }),
          });
          registerSupervisorResponderEventListener(pi, () =>
            manager.getSessionId(),
          );
          pi.on("session_start", () => {
            pi.setActiveTools(["opsx_review_spec"]);
          });
          pi.events.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (value) => {
            const req = value as SubagentDelegationRequest;
            pi.events.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
              requestId: req.requestId,
              ownerRunId: req.ownerRunId,
              nodeId: req.nodeId,
              runId: `run-${req.agent}`,
              status: "completed",
              exitCode: 0,
              agent: req.agent,
              usage: {
                input: 11,
                output: 12,
                cacheRead: 13,
                cacheWrite: 14,
                cost: 0.42,
                turns: 1,
              },
              result: {
                kind: "structured",
                value:
                  req.agent === "opsx-gap-analysis"
                    ? { summary: "Gap", findings: [] }
                    : { summary: "Approved", verdict: "OKAY", issues: [] },
              },
            });
          });
        },
      ],
    });
    await loader.reload();
    const model = runtime.getModel("usage-fixture", "local");
    if (!model) throw new Error("missing fixture model");
    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir,
      modelRuntime: runtime,
      sessionManager: manager,
      resourceLoader: loader,
      model,
      tools: ["opsx_review_spec"],
      settingsManager: sdk.SettingsManager.inMemory({
        retry: { enabled: false },
        compaction: { enabled: false },
      }),
    });
    try {
      await session.bindExtensions({
        mode: "print",
        abortHandler: () => {
          void session.abort();
        },
        onError: (e) => {
          throw new Error(e.error);
        },
      });
      await session.prompt("Run both reviews");
      const assertEntries = (
        entries: ReturnType<typeof manager.getEntries>,
      ) => {
        const results = entries.filter(
          (e) =>
            e.type === "message" &&
            e.message.role === "toolResult" &&
            e.message.toolName === "opsx_review_spec",
        );
        expect(results).toHaveLength(2);
        for (const entry of results) {
          if (entry.type !== "message" || entry.message.role !== "toolResult")
            throw new Error("bad result");
          expect(
            entry.message.isError,
            JSON.stringify(entry.message.content),
          ).toBe(false);
          expect(entry.message.usage).toMatchObject({
            input: 11,
            output: 12,
            cacheRead: 13,
            cacheWrite: 14,
            totalTokens: 50,
            cost: { total: 0.42 },
          });
          expect(entry.message.isError).toBe(false);
        }
      };
      assertEntries(manager.getEntries());
      expect(session.getSessionStats()).toMatchObject({
        tokens: { input: 22, output: 24, cacheRead: 26, cacheWrite: 28 },
        cost: 0.84,
      });
      const file = manager.getSessionFile();
      if (!file) throw new Error("missing session file");
      const reopened = sdk.SessionManager.open(file);
      assertEntries(reopened.getEntries());
      const { session: restored } = await sdk.createAgentSession({
        cwd,
        agentDir,
        modelRuntime: runtime,
        sessionManager: reopened,
        resourceLoader: loader,
        model,
        tools: ["opsx_review_spec"],
        settingsManager: sdk.SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
      });
      try {
        expect(restored.getSessionStats()).toMatchObject({
          tokens: { input: 22, output: 24, cacheRead: 26, cacheWrite: 28 },
          cost: 0.84,
        });
      } finally {
        restored.dispose();
      }
      const { revisionHash } = readPlanRevision(cwd, changeId);
      expect(
        projectRecords(cwd).readReview(changeId, revisionHash)?.verdict,
      ).toBe("OKAY");
    } finally {
      session.dispose();
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
