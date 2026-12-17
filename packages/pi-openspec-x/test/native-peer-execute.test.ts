/** Actual peer executor and default SDK child factory, using a deterministic local provider. */
import mutableFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  type AssistantMessage,
  type JsonObject,
  type Context,
} from "@earendil-works/pi-ai";
import * as peerSdk from "@earendil-works/pi-coding-agent";
import { getSandboxService } from "../../pi-sandbox/src/service.ts";
import { buildRunnerChildLaunch } from "../../pi-subagents/src/runs/background/runner-child-launch.ts";
import { buildOpsxAuditorOverride } from "../src/final-gate.ts";
import {
  registerNativePlanReviewTool,
  OPSX_REVIEW_SPEC_TOOL,
} from "../src/plan-review-tool.ts";
import { OPSX_LIFECYCLE_CHANNEL } from "../src/lifecycle.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import { OPSX_AGENT_DEFINITIONS } from "../src/agents.ts";
import { runNativePlanReview } from "../src/native-plan-review.ts";
import { projectRecords } from "../src/project-records.ts";
import { createNativeSupervisorChannel } from "../../pi-subagents/src/intercom/native-supervisor-channel.ts";
import {
  createSupervisorDispatcher,
  createSupervisorLaunchHooks,
  registerSupervisorResponderEventListener,
} from "../../pi-subagents/src/intercom/fork-supervisor-routing.ts";
import { registerPromptTemplateDelegationBridge } from "../../pi-subagents/src/slash/prompt-template-bridge.ts";
import {
  SUBAGENT_DELEGATION_CANCEL_EVENT,
  SUBAGENT_DELEGATION_REQUEST_EVENT,
} from "../../pi-subagents/src/api/delegation.ts";
import { runGoalCompletionAuditor } from "../../pi-goal-x/extensions/goal-auditor-delegation.ts";
import { createGoal } from "../../pi-goal-x/extensions/goal-record.ts";
import type { AgentConfig } from "../../pi-subagents/src/agents/agents.ts";
import { createSubagentExecutor } from "../../pi-subagents/src/runs/foreground/subagent-executor.ts";
import {
  createDefaultChildSessionFactory,
  childSessionFactory,
  setChildSessionFactory,
  type ChildSessionFactory,
} from "../../pi-subagents/src/runs/shared/child-session.ts";
import {
  TEMP_ROOT_DIR,
  INTERCOM_DETACH_REQUEST_EVENT,
  type SubagentState,
} from "../../pi-subagents/src/shared/types.ts";
const {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} = peerSdk;

/** Observe the actual atomic publication, including overwrites of the same revision. */
async function observeVerdictPublications(
  root: string,
  run: () => Promise<void>,
) {
  const dir = path.join(root, ".pi", "opsx", "reviews");
  const writes: unknown[] = [];
  const rename = fs.renameSync;
  const spy = vi
    .spyOn(mutableFs, "renameSync")
    .mockImplementation((from, to) => {
      rename(from, to);
      if (
        typeof to === "string" &&
        to.endsWith(".json") &&
        fs.realpathSync(path.dirname(to)) === dir
      )
        writes.push(JSON.parse(fs.readFileSync(to, "utf8")).data);
    });
  syncBuiltinESMExports();
  try {
    await run();
    return writes;
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
}

// This file runs in a fresh Vitest fork. Start the native runner before any
// foreground session has a chance to populate the process-wide profile registry.
test("independent runner applies child project and operator profiles", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-runner-"));
  const previous = process.cwd();
  const home = path.join(root, "agent");
  const cwd = path.join(root, "child");
  const factory = createDefaultChildSessionFactory({
    loadPiCodingAgent: async () => peerSdk,
  });
  try {
    fs.mkdirSync(path.join(home, "extensions"), { recursive: true });
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../../pi-sandbox"),
      path.join(home, "extensions/pi-sandbox"),
      "dir",
    );
    vi.stubEnv("PI_CODING_AGENT_DIR", home);
    for (const dir of [root, cwd])
      fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
    process.chdir(root);
    for (const role of ["host-only", "project-only", "override", "worker"]) {
      const agent = role === "worker" ? "opsx-worker" : "opsx-gap-analysis";
      const definition = OPSX_AGENT_DEFINITIONS[agent];
      const allowed = path.join(cwd, "reports");
      fs.mkdirSync(allowed, { recursive: true });
      for (const dir of [root, cwd])
        fs.writeFileSync(
          path.join(dir, ".pi/pi-openspec-x.json"),
          JSON.stringify({
            reviewerAllowWrite:
              (dir === root) === (role === "host-only") ? [allowed] : [],
          }),
        );
      fs.writeFileSync(
        path.join(home, "sandbox.json"),
        JSON.stringify({
          enabled: true,
          network: { disabled: true },
          profiles:
            role === "worker"
              ? { "opsx-worker": { filesystem: { allowWrite: [cwd] } } }
              : role === "override"
                ? { "opsx-reviewer": { filesystem: { allowWrite: [cwd] } } }
                : {},
        }),
      );
      const launch = buildRunnerChildLaunch(
        {
          agent,
          task: "Inspect",
          inheritProjectContext: false,
          inheritGlobalContext: false,
          inheritSkills: false,
          tools: [...definition.tools!],
          sandbox: definition.sandbox,
          subagentOnlyExtensions: [...definition.subagentOnlyExtensions!],
        },
        { cwd, id: randomUUID(), flatIndex: 0 },
        { sessionEnabled: false, watchdogStatus: () => {} },
      );
      const child = await factory.create(launch.session);
      try {
        const policy = getSandboxService(child.sessionId)?.getPolicySnapshot();
        expect(policy?.filesystemEnforced).toBe(true);
        expect(policy?.selectedProfile).toBe(definition.sandbox);
        const writes = policy!.writeBoundary;
        expect(writes.allowWrite.includes(allowed)).toBe(
          role === "project-only",
        );
        expect(writes.allowWrite.includes(cwd)).toBe(
          role === "override" || role === "worker",
        );
        expect(writes.denyWrite).not.toContain(path.join(cwd, "openspec"));
      } finally {
        await child.dispose();
      }
    }
  } finally {
    process.chdir(previous);
    await factory.dispose();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

type Scenario =
  | { kind: "gap" | "review" }
  | {
      kind: "supervised";
      outcomes:
        | "OKAY"
        | "ITERATE"
        | "unresolved"
        | "changed"
        | "tool-attempt"
        | "query"
        | "no-ask"
        | "cancel";
    }
  | { kind: "audit"; verdict: "approved" | "disapproved" }
  | { kind: "worker"; fail: boolean };
const scenarios: Scenario[] = [
  { kind: "gap" },
  { kind: "review" },
  ...(
    [
      "OKAY",
      "ITERATE",
      "query",
      "tool-attempt",
      "unresolved",
      "changed",
      "no-ask",
      "cancel",
    ] as const
  ).map((outcomes) => ({
    kind: "supervised" as const,
    outcomes,
  })),
  { kind: "audit", verdict: "disapproved" },
  { kind: "audit", verdict: "approved" },
  { kind: "worker", fail: false },
  { kind: "worker", fail: true },
];
for (const scenario of scenarios) {
  const { kind } = scenario;
  const supervised =
    scenario.kind === "supervised" ? scenario.outcomes : undefined;
  const leanPlan =
    kind === "gap" || kind === "review"
      ? kind
      : supervised
        ? "review"
        : undefined;
  const leanAudit = kind === "audit" ? scenario.verdict : undefined;
  const workerFails = kind === "worker" && scenario.fail;
  test(
    `native SDK ${kind} ${supervised ?? leanAudit ?? (workerFails ? "failed" : "")}`.trim(),
    async () => {
      let agentName = leanAudit ? "opsx-reviewer" : "opsx-worker";
      const leanAgent =
        leanPlan === "gap" ? "opsx-gap-analysis" : "opsx-plan-review";
      if (leanPlan) agentName = leanAgent;
      const structuredValue: JsonObject =
        leanPlan === "gap"
          ? { summary: "Missing work", findings: ["Document verification"] }
          : leanPlan === "review"
            ? {
                verdict: supervised === "ITERATE" ? "ITERATE" : "OKAY",
                summary: "Fixture reviewed",
                issues:
                  supervised === "ITERATE"
                    ? [
                        {
                          type: "BLOCKER",
                          basis: "confirmed",
                          location: "tasks.md",
                          description: "Clarify delivery",
                        },
                      ]
                    : [],
              }
            : leanAudit
              ? {
                  verdict: leanAudit,
                  report:
                    "Independent result from the execution window fixture",
                  findings:
                    leanAudit === "disapproved"
                      ? ["Fixture task verification is absent"]
                      : [],
                }
              : { approved: true };
      // A workspace SDK shim must fail rather than silently substituting for Pi.
      expect("__piSubagentsTestShim" in peerSdk).toBe(false);
      expect(peerSdk.ModelRuntime).toBe(ModelRuntime);
      expect(TEMP_ROOT_DIR).toBe(path.join(os.tmpdir(), "native"));
      expect(peerSdk.getAgentDir()).toBe(process.env.PI_CODING_AGENT_DIR);
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), "opsx-native-execute-"),
      );
      const planDir = path.join(root, "openspec/changes/fixture-d1");
      if (leanPlan || kind === "worker") {
        fs.mkdirSync(path.join(planDir, "specs/boundary"), { recursive: true });
        for (const [file, text] of Object.entries({
          "requirements.md": "confirmed",
          "proposal.md": "Proposal",
          "design.md": "Design",
          "tasks.md": "- [ ] 1.1 Fixture",
          "specs/boundary/spec.md": "Specification",
        }))
          fs.writeFileSync(path.join(planDir, file), text);
      }
      if (supervised) {
        fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
        fs.writeFileSync(
          path.join(root, ".pi", "pi-openspec-x.json"),
          JSON.stringify({ planReviewTimeoutSeconds: 90 }),
        );
      }
      if (kind === "gap") {
        fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
        fs.mkdirSync(path.join(root, "reports"));
        fs.writeFileSync(
          path.join(root, ".pi/pi-openspec-x.json"),
          JSON.stringify({ reviewerAllowWrite: [path.join(root, "reports")] }),
        );
      }
      const prior = childSessionFactory();
      const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
      let activeFactory: ChildSessionFactory | undefined;
      const liveSessions = new Set<
        Awaited<ReturnType<typeof createAgentSession>>["session"]
      >();
      let childShutdowns = 0,
        childRequests = 0;
      let created = 0,
        disposed = 0;
      try {
        const agentDir = path.join(root, "agent");
        fs.mkdirSync(agentDir);
        fs.mkdirSync(path.join(agentDir, "extensions"));
        fs.symlinkSync(
          path.resolve(import.meta.dirname, "../../pi-sandbox"),
          path.join(agentDir, "extensions/pi-sandbox"),
          "dir",
        );
        fs.writeFileSync(
          path.join(agentDir, "sandbox.json"),
          JSON.stringify({ enabled: true, network: { disabled: true } }),
        );
        fs.writeFileSync(
          path.join(agentDir, "settings.json"),
          JSON.stringify({
            retry: { enabled: false },
            compaction: { enabled: false },
          }),
        );
        activeFactory = createDefaultChildSessionFactory({
          loadPiCodingAgent: async () => ({
            ...peerSdk,
            ModelRuntime: new Proxy(ModelRuntime, {
              get(target, key) {
                if (key === "create")
                  return (options: Parameters<typeof ModelRuntime.create>[0]) =>
                    ModelRuntime.create({
                      ...options,
                      refreshOnCreate: false,
                      allowModelNetwork: false,
                      authPath: path.join(agentDir, "child-auth.json"),
                      modelsPath: null,
                      modelsStorePath: path.join(agentDir, "child-models.json"),
                    });
                return Reflect.get(target, key);
              },
            }),
            async createAgentSession(options) {
              const createdSession = await createAgentSession(options);
              const child = createdSession.session;
              created++;
              liveSessions.add(child);
              const dispose = child.dispose.bind(child);
              child.dispose = () => {
                dispose();
                expect(childShutdowns).toBe(created);
                disposed++;
                liveSessions.delete(child);
              };
              return createdSession;
            },
          }),
        });
        const realFactory = activeFactory;
        activeFactory = {
          ...realFactory,
          create: (launch) =>
            realFactory.create({
              ...launch,
              hooks: [
                ...launch.hooks,
                {
                  name: "fixture-shutdown",
                  factory(api) {
                    api.on("session_shutdown", async () => {
                      await new Promise<void>((resolve) =>
                        setImmediate(resolve),
                      );
                      childShutdowns++;
                    });
                  },
                },
              ],
            }),
        };
        setChildSessionFactory(activeFactory);
        const modelRuntime = await ModelRuntime.create({
          refreshOnCreate: false,
          allowModelNetwork: false,
          authPath: path.join(agentDir, "auth.json"),
          modelsPath: null,
          modelsStorePath: path.join(agentDir, "models.json"),
        });
        let parentCalls = 0,
          reviewCalls = 0,
          answerCalls = 0;
        const verdictEvents: unknown[] = [];
        const wakes: unknown[] = [],
          detaches: unknown[] = [];
        let askedRunId: string | undefined;
        let childSawReply = false;

        const protectedFile = path.join(planDir, "requirements.md");
        const workerChecks: { name: string; arguments: JsonObject }[] = [
          { name: "write", arguments: { path: protectedFile, content: "BAD" } },
          {
            name: "edit",
            arguments: {
              path: protectedFile,
              edits: [{ oldText: "confirmed", newText: "BAD" }],
            },
          },
          ...[
            `echo BAD > ${protectedFile}`,
            `rm ${protectedFile}`,
            `echo BAD > ${root}/replacement && mv ${root}/replacement ${protectedFile}`,
          ].map((command) => ({ name: "bash", arguments: { command } })),
          {
            name: "write",
            arguments: {
              path: path.join(root, "worker-source.ts"),
              content: "export {};",
            },
          },
        ];
        const outsideName = `unsubmitted-${randomUUID()}.txt`;
        const outsideSecret = randomUUID();
        if (supervised === "OKAY")
          fs.writeFileSync(path.join(root, outsideName), outsideSecret);
        let reservationsCancelled = 0;
        let abortParent: (() => void) | undefined;
        const reviewInput = "OPSX_HOST_REVIEW";
        const settledChoice =
          "The operator selected a 30-day retention period.";
        let parentRequest: Context["messages"] | undefined;
        const sideIds = new Set<string | undefined>();
        let parentId: string | undefined;
        const discarded = randomUUID();

        modelRuntime.registerProvider("boundary", {
          api: "boundary",
          apiKey: "local-test-only",
          baseUrl: "http://127.0.0.1:1/not-used",
          models: [
            {
              id: "local",
              name: "Local boundary",
              api: "boundary",
              input: ["text"],
              output: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 64000,
              maxTokens: 128,
            },
          ],
          streamSimple(
            model: { api: string; provider: string; id: string },
            context: Context,
            options?: { sessionId?: string },
          ) {
            const declaredTools = getCurrentTools(context.messages);
            const side = context.messages.some(
              (m) =>
                m.role === "user" &&
                JSON.stringify(m.content).includes(
                  "read-only coordination responder",
                ),
            );
            const parent =
              !side &&
              supervised &&
              context.messages.some(
                (m) =>
                  m.role === "user" &&
                  (typeof m.content === "string"
                    ? m.content === reviewInput
                    : m.content.some(
                        (c) => c.type === "text" && c.text === reviewInput,
                      )),
              );
            if (parent && !parentRequest) {
              parentRequest = context.messages;
              parentId = options?.sessionId;
            }
            if (!parent && !side) childRequests++;
            if (side) {
              sideIds.add(options?.sessionId);
              expect(options?.sessionId).toBeTruthy();
              expect(options?.sessionId).not.toBe(parentId);
              expect(JSON.stringify(context.messages)).not.toContain(discarded);
              expect(context.messages.slice(0, parentRequest?.length)).toEqual(
                parentRequest,
              );
              expect(JSON.stringify(context.messages)).toContain(settledChoice);
              expect(JSON.stringify(context.messages)).not.toContain(
                "opsx-host-review-call",
              );
              expect(declaredTools).toEqual(getCurrentTools(parentRequest!));
              expect(declaredTools.map((t) => t.name)).toContain(
                OPSX_REVIEW_SPEC_TOOL,
              );
              expect(JSON.stringify(context.messages)).not.toContain(
                outsideSecret,
              );
            }
            const message: AssistantMessage = {
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              content: [
                {
                  type: "text",
                  text:
                    "actual SDK local provider" +
                    "\n```acceptance-report\n" +
                    JSON.stringify({
                      criteriaSatisfied: [
                        {
                          id: "criterion-1",
                          status: "satisfied",
                          evidence: "Local deterministic boundary response.",
                        },
                      ],
                      changedFiles: [],
                      testsAddedOrUpdated: [],
                      commandsRun:
                        kind === "worker"
                          ? [
                              {
                                command:
                                  "Not applicable (native result-only fixture)",
                                result: "not-run",
                                summary:
                                  "Fixture requested no edits or checks.",
                              },
                            ]
                          : [],
                      validationOutput: [],
                      residualRisks: ["Not live model or OS validation."],
                      ...(kind === "worker" ? { noStagedFiles: true } : {}),
                      manualNotes: "SDK boundary only.",
                    }) +
                    "\n```",
                },
              ],
              stopReason: workerFails ? "error" : "stop",
              ...(workerFails
                ? { errorMessage: "deterministic child failure" }
                : {}),
              timestamp: Date.now(),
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
            };
            const toolResults = context.messages.filter(
              (m) => m.role === "toolResult",
            );
            const askResult = toolResults.find(
              (m) => m.toolName === "contact_supervisor",
            );
            if (askResult && !askResult.isError) {
              expect(JSON.stringify(askResult.content)).toContain(
                settledChoice,
              );
              childSawReply = true;
            }
            type ToolCall = Extract<
              AssistantMessage["content"][number],
              { type: "toolCall" }
            >;
            let toolCall: ToolCall | undefined;
            if (side) {
              if (supervised === "tool-attempt") {
                toolCall = {
                  type: "toolCall",
                  id: "side-write-probe",
                  name: "write",
                  arguments: { path: outsideName, content: "BAD" },
                };
              } else {
                if (answerCalls === 1)
                  expect(
                    context.messages.some(
                      (m) =>
                        m.role === "assistant" &&
                        JSON.stringify(m.content).includes(settledChoice),
                    ),
                  ).toBe(true);
                message.content = [
                  {
                    type: "text",
                    text: JSON.stringify(
                      supervised === "unresolved"
                        ? {
                            kind: "unresolved",
                            reason:
                              "The new release region requires a user decision.",
                          }
                        : { kind: "reply", message: settledChoice },
                    ),
                  },
                ];
              }
            } else if (parent) {
              if (
                !toolResults.some((m) => m.toolName === OPSX_REVIEW_SPEC_TOOL)
              )
                toolCall = {
                  type: "toolCall",
                  id: "opsx-host-review-call",
                  name: OPSX_REVIEW_SPEC_TOOL,
                  arguments: { kind: "review" },
                };
            } else if (kind === "worker" && !workerFails) {
              const checks = toolResults.filter((r) =>
                r.toolCallId.startsWith("guard-check-"),
              );
              const next = workerChecks[checks.length];
              if (next)
                toolCall = {
                  type: "toolCall",
                  id: `guard-check-${checks.length}`,
                  ...next,
                };
            } else if (supervised === "query" && !askResult) {
              toolCall = {
                type: "toolCall",
                id: "query-current",
                name: "contact_supervisor",
                arguments: {
                  reason: "need_decision",
                  message: 'opsx_query_conversation:{"query":"retention"}',
                },
              };
            } else if (
              supervised === "OKAY" &&
              askResult &&
              toolResults.filter((m) => m.toolName === "contact_supervisor")
                .length === 1
            ) {
              toolCall = {
                type: "toolCall",
                id: "ask-again",
                name: "contact_supervisor",
                arguments: {
                  reason: "need_decision",
                  message: "Repeat your earlier retention answer.",
                },
              };
            } else if (supervised && supervised !== "no-ask" && !askResult) {
              toolCall = {
                type: "toolCall",
                id: "ask-operator",
                name: "contact_supervisor",
                arguments: {
                  reason: "need_decision",
                  message:
                    supervised === "unresolved"
                      ? "Which new region should this release target?"
                      : "What release retention period did the operator choose?",
                },
              };
            } else if (
              !supervised &&
              (leanPlan || leanAudit) &&
              !toolResults.length
            ) {
              const policy = getSandboxService(
                [...liveSessions][0].sessionId,
              )?.getPolicySnapshot();
              expect(policy?.selectedProfile).toBe("opsx-reviewer");
              expect(policy?.filesystemEnforced).toBe(true);
              expect(
                policy?.writeBoundary.allowWrite.includes(
                  path.join(root, "reports"),
                ),
              ).toBe(kind === "gap");
              toolCall = {
                type: "toolCall",
                id: "inspect",
                name: "bash",
                arguments: { command: "printf 'read-only\\n' | tail -1" },
              };
            } else if (leanPlan || leanAudit) {
              if (!supervised)
                expect(JSON.stringify(toolResults)).toContain("read-only");
              toolCall = {
                type: "toolCall",
                id: "native-structured-audit",
                name: "structured_output",
                arguments: { value: structuredValue },
              };
            }
            if (side) {
              answerCalls++;
              if (supervised === "cancel")
                queueMicrotask(() => abortParent?.());
              if (supervised === "changed")
                fs.appendFileSync(path.join(planDir, "design.md"), "changed");
            }
            if (toolCall) {
              message.content = [toolCall];
              message.stopReason = "toolUse";
            }
            const stream = createAssistantMessageEventStream();
            queueMicrotask(() => {
              stream.push({ type: "start", partial: message });
              if (toolCall) {
                stream.push({
                  type: "toolcall_end",
                  contentIndex: 0,
                  toolCall,
                  partial: message,
                });
                setTimeout(() => {
                  stream.push({ type: "done", reason: "toolUse", message });
                  stream.end(message);
                }, 200);
                return;
              }
              if (
                message.stopReason === "error" ||
                message.stopReason === "aborted"
              )
                stream.push({
                  type: "error",
                  reason: message.stopReason,
                  error: message,
                });
              else stream.push({ type: "done", reason: "stop", message });
              stream.end(message);
            });
            return stream;
          },
        } as never);
        const errors: string[] = [];
        const manager = SessionManager.create(
          root,
          path.join(root, "sessions"),
        );
        if (supervised) {
          const seed = manager.appendMessage({
            role: "user",
            content: "old context",
            timestamp: Date.now(),
          });
          manager.appendMessage({
            role: "user",
            content: discarded,
            timestamp: Date.now(),
          });
          manager.branch(seed);
          const retained = manager.appendMessage({
            role: "user",
            content: settledChoice,
            timestamp: Date.now(),
          });
          if (supervised === "OKAY")
            manager.appendCompaction(
              "long-review-summary:" + "a".repeat(270000),
              retained,
              90000,
            );
        }
        const state: SubagentState = {
          baseCwd: root,
          foregroundControls: new Map(),
          lastForegroundControlId: null,
          currentSessionId: "parent",
          completionOwnerId: randomUUID(),
          asyncJobs: new Map(),
          cleanupTimers: new Map(),
          lastUiContext: null,
          poller: null,
          completionSeen: new Map(),
          watcher: null,
          watcherRestartTimer: null,
          resultFileCoalescer: { schedule: () => false, clear() {} },
        };
        let result:
          | Awaited<
              ReturnType<ReturnType<typeof createSubagentExecutor>["execute"]>
            >
          | undefined;
        const loader = new DefaultResourceLoader({
          cwd: root,
          agentDir,
          noExtensions: true,
          noSkills: true,
          noContextFiles: true,
          noPromptTemplates: true,
          noThemes: true,
          extensionFactories: [
            (pi) => {
              const executePeer = async (
                ctx: Parameters<
                  ReturnType<typeof createSubagentExecutor>["executePublic"]
                >[4],
                id: string,
                params: Parameters<
                  ReturnType<typeof createSubagentExecutor>["executePublic"]
                >[1],
                signal: AbortSignal,
                progress?: Parameters<
                  ReturnType<typeof createSubagentExecutor>["executeDelegated"]
                >[3],
                supervisorHooks?: ReturnType<
                  typeof createSupervisorLaunchHooks
                >,
              ) => {
                state.currentSessionId =
                  ctx.sessionManager.getSessionFile() ??
                  ctx.sessionManager.getSessionId();
                const executor = createSubagentExecutor({
                  pi,
                  state,
                  config: {
                    ...(supervised
                      ? { intercomBridge: { mode: "always" as const } }
                      : {}),
                    missions: {
                      directory: path.join(root, "missions"),
                      globalIndex: false,
                      globalIndexDir: path.join(root, "index"),
                    },
                  },
                  asyncByDefault: false,
                  waitToolEnabled: false,
                  tempArtifactsDir: root,
                  getSubagentSessionRoot: () => root,
                  expandTilde: (value: string) => value,
                  discoverAgents: () => ({
                    agents: [
                      {
                        name: agentName,
                        sandbox:
                          OPSX_AGENT_DEFINITIONS[
                            agentName as keyof typeof OPSX_AGENT_DEFINITIONS
                          ].sandbox,
                        subagentOnlyExtensions: [
                          ...(OPSX_AGENT_DEFINITIONS[
                            agentName as keyof typeof OPSX_AGENT_DEFINITIONS
                          ].subagentOnlyExtensions ?? []),
                        ],
                        systemPromptMode: "replace",
                        systemPrompt: "Local SDK worker fixture.",
                        source: "runtime",
                        filePath: path.join(root, "fixture-worker.md"),
                        description: "Peer boundary",
                        model: "boundary/local",
                        inheritProjectContext: false,
                        inheritGlobalContext: false,
                        inheritSkills: false,
                        ...(kind === "worker"
                          ? {
                              tools: [
                                ...(OPSX_AGENT_DEFINITIONS["opsx-worker"]
                                  .tools ?? []),
                              ],
                              systemPrompt:
                                OPSX_AGENT_DEFINITIONS["opsx-worker"]
                                  .systemPrompt,
                              acceptanceRole: "writer" as const,
                            }
                          : {}),
                        ...(leanAudit
                          ? {
                              tools: [
                                ...(OPSX_AGENT_DEFINITIONS["opsx-reviewer"]
                                  .tools ?? []),
                              ],
                              systemPrompt:
                                OPSX_AGENT_DEFINITIONS["opsx-reviewer"]
                                  .systemPrompt,
                              acceptanceRole: "read-only" as const,
                            }
                          : {}),
                        ...(leanPlan
                          ? {
                              tools: [
                                ...(OPSX_AGENT_DEFINITIONS[leanAgent].tools ??
                                  []),
                              ],
                              systemPrompt:
                                OPSX_AGENT_DEFINITIONS[leanAgent].systemPrompt,
                              acceptanceRole: "read-only" as const,
                              model: "boundary/local",
                              inheritProjectContext: false,
                            }
                          : {}),
                      },
                    ] satisfies AgentConfig[],
                  }),
                } as unknown as Parameters<typeof createSubagentExecutor>[0]);
                result =
                  leanPlan || leanAudit
                    ? await executor.executeDelegated(
                        id,
                        params,
                        signal,
                        progress,
                        ctx,
                        supervisorHooks,
                      )
                    : await executor.executePublic(
                        id,
                        params,
                        signal,
                        undefined,
                        ctx,
                      );
                return result;
              };
              if (supervised) {
                const getOwner = () => state.supervisorOwnerSessionId ?? null;
                const disposeResponder =
                  registerSupervisorResponderEventListener(pi, getOwner);
                const channel = createNativeSupervisorChannel(pi, state, {
                  supervisorDispatcher: createSupervisorDispatcher(
                    pi,
                    getOwner,
                  ),
                  parentWake: {
                    sendMessage(message: unknown) {
                      wakes.push(message);
                    },
                  } as never,
                });
                let context: peerSdk.ExtensionContext | null = null;
                const bridge = registerPromptTemplateDelegationBridge({
                  events: pi.events,
                  getContext: () => context,
                  execute: () => {
                    throw new Error("Legacy review is not expected");
                  },
                  executeStructured(id, params, signal, ctx, update, request) {
                    if (!request)
                      throw new Error("Missing native delegation identity");
                    expect(request.timeoutMs).toBe(90_000);
                    expect(params.timeoutMs).toBe(90_000);
                    expect(params).toMatchObject({
                      artifacts: true,
                      async: false,
                      foregroundOnly: true,
                    });
                    const hooks = createSupervisorLaunchHooks(
                      pi,
                      request,
                      getOwner,
                    );
                    expect(hooks).toBeDefined();
                    return executePeer(ctx, id, params, signal, update, {
                      beforeNativeChildLaunch(route) {
                        expect(route.bridgeActive).toBe(true);
                        hooks!.beforeNativeChildLaunch(route);
                        askedRunId = route.runId;
                      },
                      release: () => hooks!.release(),
                    });
                  },
                });
                const offRequest = pi.events.on(
                  SUBAGENT_DELEGATION_REQUEST_EVENT,
                  () => {
                    reviewCalls++;
                  },
                );
                const offCancel = pi.events.on(
                  SUBAGENT_DELEGATION_CANCEL_EVENT,
                  () => {
                    reservationsCancelled++;
                  },
                );
                const offDetach = pi.events.on(
                  INTERCOM_DETACH_REQUEST_EVENT,
                  (event) => detaches.push(event),
                );
                const offVerdict = pi.events.on(
                  OPSX_LIFECYCLE_CHANNEL,
                  (event) => verdictEvents.push(event),
                );
                pi.on("session_start", (_event, ctx) => {
                  context = ctx;
                  state.currentSessionId =
                    ctx.sessionManager.getSessionFile() ??
                    ctx.sessionManager.getSessionId();
                  state.supervisorOwnerSessionId =
                    ctx.sessionManager.getSessionId();
                  channel.start();
                });
                pi.on("session_shutdown", () => {
                  bridge.dispose();
                  channel.dispose();
                  disposeResponder();
                  offRequest();
                  offCancel();
                  offDetach();
                  offVerdict();
                });
                registerNativePlanReviewTool(pi, {
                  planning: () => ({
                    changeId: "fixture-d1",
                    project: root,
                    mode: "plan",
                    token: "host-review",
                    assertCurrent() {},
                  }),
                });
                return;
              }
              pi.registerCommand("native-boundary", {
                description: "Native peer fixture",
                async handler(_args, ctx) {
                  if (leanPlan) {
                    const releaseResponder =
                      registerSupervisorResponderEventListener(pi, () =>
                        ctx.sessionManager.getSessionId(),
                      );
                    const bridge = registerPromptTemplateDelegationBridge({
                      events: pi.events,
                      getContext: () => ctx,
                      execute: (id, params, signal, parent, update) =>
                        executePeer(parent, id, params, signal, update),
                    });
                    try {
                      const outcome = await runNativePlanReview(pi.events, {
                        kind: leanPlan,
                        supervisor: {
                          sessionId: ctx.sessionManager.getSessionId(),
                        },
                        project: root,
                        changeId: "fixture-d1",
                        assertCurrent() {
                          expect(ctx.sessionManager.getSessionId()).toBe(
                            manager.getSessionId(),
                          );
                        },
                      });
                      const { revisionHash } = readPlanRevision(
                        root,
                        "fixture-d1",
                      );
                      expect(outcome.result).toMatchObject({
                        kind: leanPlan,
                        runId: result?.details?.runId,
                      });
                      expect(result?.details?.results[0]?.agent).toBe(
                        leanAgent,
                      );
                      expect(
                        result?.details?.results[0]?.structuredOutput,
                      ).toEqual(structuredValue);
                      if (leanPlan === "review")
                        expect(
                          projectRecords(root).readReview(
                            "fixture-d1",
                            revisionHash,
                          ),
                        ).toMatchObject({
                          verdict: "OKAY",
                          source: { runId: result?.details?.runId },
                        });
                      else {
                        const records = projectRecords(root);
                        expect(
                          records.readReview("fixture-d1", revisionHash),
                        ).toBeUndefined();
                        expect(
                          records.readAdvisory("fixture-d1"),
                        ).toMatchObject({
                          findings: ["Document verification"],
                          source: { runId: result?.details?.runId },
                        });
                      }
                      expect(
                        fs.existsSync(path.join(planDir, "reviews.md")),
                      ).toBe(false);
                    } finally {
                      bridge.dispose();
                      releaseResponder();
                    }
                    return;
                  }
                  if (leanAudit) {
                    const bridge = registerPromptTemplateDelegationBridge({
                      events: pi.events,
                      getContext: () => ctx,
                      execute: (id, params, signal, parent, update) =>
                        executePeer(parent, id, params, signal, update),
                    });
                    const releaseResponder =
                      registerSupervisorResponderEventListener(pi, () =>
                        ctx.sessionManager.getSessionId(),
                      );
                    const window =
                      "Goal execution window: src/reviewed-fixture.ts";
                    let auditTask: string | undefined;
                    const observe = pi.events.on(
                      SUBAGENT_DELEGATION_REQUEST_EVENT,
                      (raw) => {
                        if (
                          raw &&
                          typeof raw === "object" &&
                          "task" in raw &&
                          typeof raw.task === "string"
                        )
                          auditTask = raw.task;
                      },
                    );
                    try {
                      const outcome = await runGoalCompletionAuditor({
                        ctx,
                        events: pi.events,
                        goal: createGoal({
                          objective:
                            "Review the independently checked fixture specification",
                          autoContinue: false,
                          sisyphus: false,
                        }),
                        detailedSummary: "Lean audit fixture",
                        settings: { auditor: buildOpsxAuditorOverride() },
                        changeManifest: window,
                        skipPreflight: true,
                        timeouts: { startedMs: 5000, terminalMs: 10000 },
                        beforeAuditLaunch: (request) =>
                          request.agent === "opsx-reviewer",
                      });
                      expect(outcome, JSON.stringify(outcome)).toMatchObject({
                        approved: leanAudit === "approved",
                        disapproved: leanAudit === "disapproved",
                      });
                      expect(auditTask).toContain(window);
                      expect(auditTask).toContain(
                        "independently checked fixture specification",
                      );
                      expect(result?.details?.results[0]?.agent).toBe(
                        "opsx-reviewer",
                      );
                      expect(
                        result?.details?.results[0]?.structuredOutput,
                      ).toEqual(structuredValue);
                    } finally {
                      observe();
                      releaseResponder();
                      bridge.dispose();
                    }
                    return;
                  }
                  await executePeer(
                    ctx,
                    "host-call",
                    {
                      agent: "opsx-worker",
                      task: "fixture",
                      includeProgress: false,
                      artifacts: false,
                    },
                    new AbortController().signal,
                  );
                },
              });
            },
          ],
        });
        await loader.reload();
        const { session } = await createAgentSession({
          cwd: root,
          agentDir,
          modelRuntime,
          model: modelRuntime.getModel("boundary", "local")!,
          sessionManager: manager,
          resourceLoader: loader,
          settingsManager: SettingsManager.inMemory({
            retry: { enabled: false },
            compaction: { enabled: false },
          }),
          tools: supervised ? [OPSX_REVIEW_SPEC_TOOL] : [],
        });
        const reviewUpdates: string[] = [];
        session.subscribe((event) => {
          if (event.type === "agent_start") parentCalls++;
          if (
            event.type === "tool_execution_update" &&
            event.toolName === OPSX_REVIEW_SPEC_TOOL
          )
            reviewUpdates.push(JSON.stringify(event.partialResult));
        });
        try {
          await session.bindExtensions({
            mode: "print",
            onError: (event) => errors.push(event.error),
          });
          if (supervised) {
            const { revisionHash } = readPlanRevision(root, "fixture-d1");
            abortParent = () => {
              void session.abort();
            };
            using forks = vi.spyOn(
              SessionManager.prototype,
              "createBranchedSession",
            );
            const writes = await observeVerdictPublications(root, async () => {
              await session.prompt(reviewInput);
              await session.waitForIdle();
            });
            if (supervised === "OKAY") {
              expect(
                Buffer.byteLength(JSON.stringify(parentRequest)),
              ).toBeGreaterThan(256 * 1024);
              expect(JSON.stringify(parentRequest)).not.toContain(discarded);
            }
            if (supervised === "tool-attempt")
              expect(fs.existsSync(path.join(root, outsideName))).toBe(false);
            expect(errors).toEqual([]);
            expect(
              { parentCalls, reviewCalls, answerCalls, created },
              JSON.stringify(
                manager
                  .getBranch()
                  .flatMap((entry) =>
                    entry.type === "message" &&
                    entry.message.role === "toolResult"
                      ? entry.message.content
                      : [],
                  ),
              ),
            ).toEqual({
              parentCalls: 1,
              reviewCalls: 1,
              answerCalls:
                supervised === "no-ask" || supervised === "query"
                  ? 0
                  : supervised === "OKAY"
                    ? 2
                    : 1,
              created: 1,
            });
            expect(sideIds.size).toBe(answerCalls ? 1 : 0);
            expect(forks).toHaveBeenCalledTimes(sideIds.size);
            expect(wakes).toEqual([]);
            expect(detaches).toEqual([]);
            const verdict = projectRecords(root).readReview(
              "fixture-d1",
              revisionHash,
            );
            const results = manager
              .getBranch()
              .flatMap((e) =>
                e.type === "message" &&
                e.message.role === "toolResult" &&
                e.message.toolName === OPSX_REVIEW_SPEC_TOOL
                  ? [e.message]
                  : [],
              );
            if (supervised === "cancel") {
              expect(writes).toEqual([]);
              expect(reservationsCancelled).toBe(1);
              expect(childSawReply).toBe(false);
              expect(verdict).toBeUndefined();
              expect(verdictEvents).toEqual([]);
              return;
            }
            expect(results).toHaveLength(1);
            expect(askedRunId).toEqual(expect.any(String));
            if (
              supervised === "OKAY" ||
              supervised === "ITERATE" ||
              supervised === "no-ask" ||
              supervised === "query"
            ) {
              expect(childSawReply).toBe(supervised !== "no-ask");
              expect(reviewUpdates[0]).toContain("Starting reviewer");
              expect(
                reviewUpdates
                  .slice(1)
                  .some((update) => /Running |Reviewing/.test(update)),
              ).toBe(true);
              const transcript = result?.details?.results[0]?.transcriptPath;
              expect(transcript).toEqual(expect.any(String));
              const transcriptText = fs.readFileSync(transcript!, "utf8");
              expect(transcriptText).toContain('"source":"foreground"');
              expect(transcriptText).toContain("Fixture reviewed");
              expect(verdict).toMatchObject({
                verdict:
                  supervised === "no-ask" || supervised === "query"
                    ? "OKAY"
                    : supervised,
                source: { runId: askedRunId },
              });
              expect(writes).toHaveLength(1);
              expect(writes[0]).toMatchObject({
                verdict:
                  supervised === "no-ask" || supervised === "query"
                    ? "OKAY"
                    : supervised,
                revisionHash,
                source: { runId: askedRunId },
              });
              expect(writes[0]).toEqual(verdict);
              expect(verdictEvents).toHaveLength(1);
              expect(results[0]?.isError).toBe(false);
            } else {
              expect(writes).toEqual([]);
              expect(childSawReply).toBe(false);
              expect(verdict).toBeUndefined();
              expect(verdictEvents).toEqual([]);
              expect(results[0]?.isError).toBe(true);
              expect(JSON.stringify(results[0])).toMatch(
                supervised === "unresolved"
                  ? /new release region/
                  : supervised === "tool-attempt"
                    ? /side session|unexpected tool call/
                    : /Plan changed/,
              );
            }
            return;
          }
          await session.prompt("/native-boundary");
          await session.waitForIdle();
          expect(errors).toEqual([]);
          expect(parentCalls).toBe(0);
          expect(result?.details?.runId).toEqual(expect.any(String));
          const native = result?.details?.results[0];
          expect(native?.sessionFile).toEqual(expect.any(String));
          expect(path.relative(root, native!.sessionFile!)).not.toMatch(
            /^\.\./,
          );
          const transcript = fs.readFileSync(native!.sessionFile!, "utf8");
          expect(transcript).not.toContain('"toolName":"report_work"');
          if (kind === "worker") {
            expect(result?.details?.mode).toBe("single");
            expect(native?.agent).toBe("opsx-worker");
            expect(native?.exitCode).toBe(workerFails ? 1 : 0);
            expect(childRequests).toBe(
              workerFails ? 1 : 1 + workerChecks.length,
            );
            if (!workerFails) {
              const results = transcript
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line).message)
                .filter(
                  (m) =>
                    m?.role === "toolResult" &&
                    m.toolCallId.startsWith("guard-check-"),
                );
              expect(
                results.map((r) => r.isError),
                JSON.stringify(results),
              ).toEqual([true, true, true, true, true, false]);
              for (const result of results.slice(0, 2))
                expect(JSON.stringify(result.content)).toMatch(/denyWrite/);
              expect(fs.readFileSync(protectedFile, "utf8")).toBe("confirmed");
              expect(
                fs.readFileSync(path.join(root, "worker-source.ts"), "utf8"),
              ).toBe("export {};");
              for (const result of results.slice(2, 5))
                expect(JSON.stringify(result.content)).toMatch(
                  /Read-only file system|Permission denied|Operation not permitted|Device or resource busy/i,
                );
              expect(result?.isError).not.toBe(true);
              expect(native?.acceptance?.status).toBe("checked");
              expect(native?.finalOutput).toContain(
                "actual SDK local provider",
              );
            }
            expect(manager.getBranch()).not.toContainEqual(
              expect.objectContaining({
                type: "custom",
                customType: "pi-openspec-x/flow-event",
              }),
            );
          }
        } finally {
          await session.extensionRunner.emit({
            type: "session_shutdown",
            reason: "quit",
          });
          session.dispose();
          await modelRuntime.settleCredentialWrites();
        }
        await activeFactory.dispose();
        expect(created).toBe(1);
        expect(disposed).toBe(1);
        expect(childShutdowns).toBe(1);
        expect(liveSessions.size).toBe(0);
      } finally {
        try {
          await activeFactory?.dispose();
        } finally {
          setChildSessionFactory(prior);
          if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
          else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    },
    30000,
  );
}
