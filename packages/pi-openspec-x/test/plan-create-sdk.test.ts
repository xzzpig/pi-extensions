import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { obj, str } from "@earendil-works/pi-schema";
import { createGoalCore } from "../../pi-goal-x/extensions/goal-state.ts";
import { registerGoalCommands } from "../../pi-goal-x/extensions/goal-commands.ts";
import { registerGoalEvents } from "../../pi-goal-x/extensions/goal-events.ts";
import { getGoalWorkflowControl } from "../../pi-goal-x/extensions/goal-workflow-control.ts";
import {
  getOpenspecArtifactInstructions,
  probeOpenspecVersion,
  resolveOpenspecBinary,
  runOpenspecJson,
} from "../src/cli.ts";
import { createResourcesDiscoverHandler } from "../src/discover.ts";
import { registerFlowChangeSelection } from "../src/flow-change-selection.ts";
import {
  createCurrentChangeReader,
  createProjectFlowStatus,
} from "../src/project-flow-status.ts";
import { registerImplementationEntry } from "../src/implementation-entry.ts";
import { registerFlowCommand } from "../src/flow-command.ts";
import {
  getSandboxService,
  registerSandboxService,
} from "../../pi-sandbox/src/service.ts";
import { buildSandboxProfiles } from "../src/sandbox-profiles.ts";
import { registerFlowExplore } from "../src/flow-explore.ts";
import { CREATE_PLAN_CHANGE, registerPlanCreate } from "../src/plan-create.ts";
import {
  registerNativePlanReviewTool,
  OPSX_REVIEW_SPEC_TOOL,
} from "../src/plan-review-tool.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import { projectRecords } from "../src/project-records.ts";
import { loadVersionedSandboxService } from "../src/dependencies.ts";
import {
  SUBAGENT_DELEGATION_REQUEST_EVENT,
  SUBAGENT_DELEGATION_RESPONSE_EVENT,
  type SubagentDelegationRequest,
} from "@xzzpig/pi-subagents/delegation";
import { registerSupervisorResponderEventListener } from "../../pi-subagents/src/intercom/fork-supervisor-routing.ts";
import { registerPlanEntry } from "../src/plan-entry.ts";

const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(
  /* @vite-ignore */ process.env.OPSX_TEST_SDK_ENTRY ??
    "@earendil-works/pi-coding-agent"
);
const sandboxEntry = path.resolve(
  import.meta.dirname,
  "../../pi-sandbox/index.ts",
);

const GRANTED_EXPLORE_FILE = "openspec/exploration-note.md";

function expectBlockedWorkflowTool(
  branch: readonly unknown[],
  toolName: string,
) {
  expect(branch).toContainEqual(
    expect.objectContaining({
      type: "message",
      message: expect.objectContaining({
        role: "toolResult",
        toolName,
        isError: true,
        content: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining(
              "does not authorize workflow operations",
            ),
          }),
        ]),
      }),
    }),
  );
}

function installSessionGrantUI(
  runner: import("@earendil-works/pi-coding-agent").AgentSession["extensionRunner"],
) {
  const original = runner.getUIContext();
  let selected = false;
  runner.setUIContext(
    {
      ...original,
      async select(_title, options) {
        const grant = "Allow for this session only";
        expect(options).toContain(grant);
        selected = true;
        return grant;
      },
    },
    "rpc",
  );
  return () => {
    runner.setUIContext(original, "rpc");
    return selected;
  };
}
async function grantNativeSessionWrite(
  runner: import("@earendil-works/pi-coding-agent").AgentSession["extensionRunner"],
  session: import("@earendil-works/pi-coding-agent").AgentSession,
) {
  const restore = installSessionGrantUI(runner);
  try {
    await session.prompt(`/sandbox-allow write ${GRANTED_EXPLORE_FILE}`);
  } finally {
    expect(restore()).toBe(true);
  }
}

test.each([
  "handoff-approved",
  "handoff-busy-research",
  "handoff-busy-control",
  "handoff-refused",
  "handoff-skeleton",
  "handoff-failed",
  "handoff-changed",
  "handoff-baseline",
  "handoff-recovery",
  "handoff-rollback",
  "explore-plan-aborted",
  "explore-queued-lost",
  "explore-prefix",
  "explore-queued",
  "explore-native",
  "explore-native-control",
  "explore",
  "explore-input-handled",
  "explore-auth-failed",
  "explore-temp-default",
  "explore-named-override",
  "explore-profile-changed",
  "explore-delayed",
  "explore-profile-reapplied",
  "explore-existing-planner",
  "explore-existing-planner-replaced",
  "explore-plan-busy",
  "explore-plan-agent",
  "explore-plan-reject",
  "explore-interrupted",
  "explore-switch-before-delivery",
  "explore-switch-running",
  "explore-session-grant",
  "explore-foreign-bash",
  "explore-restore-refused",
  "explore-isolation-off",
  "explore-bash-missing",
  "explore-active",
  "explore-paused",
  "explore-keep",
  "explore-dismiss",
  "explore-headless",
  "explore-changed-focus",
  "create-foreign-bash",
  "research",
  "parallel-research",
  "research-retry",
  "research-abort",
  "research-bash-lost",
  "research-bash-grant",
  "research-takeover",
  "research-reselected",
  "stale-handoff",
  "create-restore-refused",
  "ordinary",
  "success",
  "duplicate",
  "fallback",
  "refuse-schema",
  "refuse-body",
  "collision",
  "no-root",
  "no-isolation",
  "deny-write",
  "activation-lost",
  "agent-activation-lost",
  "agent-success",
  "agent-named-success",
  "agent-collision",
  "agent-refuse-body",
  "agent-stale-handoff",
  "blocked-focused",
  "blocked-open",
  "blocked-handoff",
  "blocked-unreadable",
  "blocked-confirm",
  "blocked-picker",
  "named-create",
  "named-review",
  "cancelled",
  "auth-retry",
  "switched",
])(
  "fixed host creates only within its explicit startup: %s",
  // Real creation now also probes, derives, resolves and validates the CLI schema.
  { timeout: 90_000 },
  async (testCase) => {
    const agent = testCase.startsWith("agent-");
    const namedAgent = testCase === "agent-named-success";
    const note = [
      "success",
      "agent-success",
      "agent-named-success",
      "named-create",
    ].includes(testCase)
      ? "CREATE_NOTE -- 约束"
      : undefined;
    let firstInput = "";
    const scenario = namedAgent ? "success" : testCase.replace(/^agent-/, "");
    const underRuntimeTmp = scenario === "explore-temp-default";
    if (underRuntimeTmp)
      fs.mkdirSync("/tmp/agents", { recursive: true, mode: 0o700 });
    const cwd = fs.mkdtempSync(
      path.join(
        underRuntimeTmp ? "/tmp/agents" : os.tmpdir(),
        "opsx-create-host-",
      ),
    );
    const allowedWrite =
      underRuntimeTmp || scenario === "explore-named-override";
    const deniedExplore =
      scenario === "explore-isolation-off" ||
      scenario === "explore-bash-missing" ||
      scenario === "explore-foreign-bash";
    const agentDir = path.join(cwd, "agent");
    const blocked = scenario.startsWith("blocked-");
    const nativeGoal =
      scenario === "blocked-focused" || scenario === "blocked-open";
    const seedBinding = (goalId = "fixture-goal") => {
      const records = projectRecords(cwd);
      const binding = {
        goalId,
        changeId: "new-change",
        revisionHash: "a".repeat(64),
        mode: "direct" as const,
      };
      records.bindGoal(binding);
      if (scenario === "blocked-handoff")
        records.beginReplan(binding, "previous-session");
    };
    const auto = scenario.startsWith("explore-native");
    const focusedExplore =
      auto ||
      [
        "explore-active",
        "explore-paused",
        "explore-keep",
        "explore-dismiss",
        "explore-headless",
        "explore-changed-focus",
        "explore-isolation-off",
        "explore-bash-missing",
        "explore-foreign-bash",
      ].includes(scenario);
    const busyResearch = scenario.startsWith("handoff-busy-");
    const handoff = scenario.startsWith("handoff-");
    const explores = scenario.startsWith("explore");
    const checkPrefix = scenario === "explore-prefix";
    const snapshots: Message[][] = [];
    const grantExplore = scenario === "explore-session-grant";
    const foreignBash =
      scenario === "explore-foreign-bash" || scenario === "create-foreign-bash";
    const research = scenario === "research";
    const runningSwitch = scenario === "explore-switch-running";
    const goalToolsPath = path.resolve(
      import.meta.dirname,
      "../../pi-goal-x/extensions/goal-tools.ts",
    );
    const registerGoalTools =
      nativeGoal || focusedExplore || grantExplore || research
        ? (await import(/* @vite-ignore */ goalToolsPath)).registerGoalTools
        : undefined;
    const goalDirectory = path.join(cwd, ".pi", "goals");
    const snapshot = () => {
      if (!fs.existsSync(goalDirectory)) return [];
      return fs
        .readdirSync(goalDirectory, { recursive: true, encoding: "utf8" })
        .filter(
          (name) =>
            name.endsWith(".md") ||
            name.endsWith(".jsonl") ||
            name.endsWith(".baseline.json"),
        )
        .sort()
        .map((name) => [
          name,
          fs.readFileSync(path.join(goalDirectory, name), "utf8"),
        ]);
    };
    const changes = path.join(cwd, "openspec", "changes");
    fs.mkdirSync(agentDir);
    if (scenario !== "no-root") {
      fs.mkdirSync(changes, { recursive: true });
      fs.writeFileSync(
        path.join(cwd, "openspec", "config.yaml"),
        "schema: spec-driven\n",
      );
    }
    const directory = path.join(changes, "new-change");
    const artifacts = {
      "proposal.md": "# Same run\n",
      "design.md": agent
        ? "## 委托编排\n仅任务 1.1，无前置依赖，串行执行。\n"
        : "Design fixture\n",
      "tasks.md": "- [ ] 1.1 Task fixture\n",
      "specs/fixture.md": "Specification fixture\n",
    };
    if (
      busyResearch ||
      scenario === "named-review" ||
      scenario.startsWith("explore-existing-planner") ||
      scenario.startsWith("explore-plan-")
    ) {
      fs.mkdirSync(path.join(directory, "specs"), { recursive: true });
      fs.writeFileSync(path.join(directory, "requirements.md"), "已确认需求");
      for (const [file, body] of Object.entries(artifacts))
        fs.writeFileSync(path.join(directory, file), body);
    }
    if (scenario === "fallback" || scenario === "refuse-schema")
      fs.mkdirSync(path.join(cwd, "openspec/schemas/opsx-spec-driven"), {
        recursive: true,
      });
    if (scenario === "collision") {
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, "sentinel"), "not ours");
    }
    fs.writeFileSync(
      path.join(agentDir, "sandbox.json"),
      JSON.stringify({
        enabled: true,
        network: { disabled: true },
        filesystem: {
          allowWrite: [cwd],
          disabled:
            scenario === "no-isolation" || scenario === "explore-isolation-off",
        },
        profiles: {
          operator: { filesystem: { allowWrite: [cwd] } },
          ...(scenario === "explore-named-override"
            ? {
                "opsx-explore": {
                  filesystem: {
                    allowWrite: [cwd],
                  },
                },
              }
            : {}),
          "opsx-planner": {
            filesystem: {
              allowWrite: [
                path.join(
                  cwd,
                  scenario === "deny-write" ? "agent" : "openspec",
                ),
              ],
            },
          },
        },
      }),
    );
    vi.stubEnv("XDG_DATA_HOME", path.join(agentDir, "xdg"));
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const runtime = await sdk.ModelRuntime.create({
        refreshOnCreate: false,
        allowModelNetwork: false,
        authPath: path.join(agentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: path.join(agentDir, "cache.json"),
      });
      let calls = 0;
      const changedProfiles: (string | undefined)[] = [];
      const nativeRuns: unknown[] = [];
      let beginSwitch!: () => void;
      const switchReady = new Promise<void>((resolve) => {
        beginSwitch = resolve;
      });
      let delegated = 0;
      let implementationAttempts = 0;
      let bashSource: string | undefined;
      const creationCommands: string[] = [];
      const manager = sdk.SessionManager.create(
        cwd,
        path.join(cwd, "sessions"),
      );
      const request = {
        name: CREATE_PLAN_CHANGE,
        arguments: { changeId: "new-change", requirements: "已确认需求" },
      };
      const review = {
        name: OPSX_REVIEW_SPEC_TOOL,
        arguments: { kind: "review" },
      };
      const writes = Object.entries(artifacts).map(([file, content]) => ({
        name: "write",
        arguments: { path: `openspec/changes/new-change/${file}`, content },
      }));
      const requests: Array<{
        name: string;
        arguments: Record<string, string>;
      }> = [request];
      if (scenario === "research-retry")
        requests.splice(
          0,
          1,
          { name: "bash", arguments: { command: "echo first" } },
          { name: "bash", arguments: { command: "touch leaked" } },
          review,
        );
      if (scenario === "research-abort")
        requests.unshift({ name: "bash", arguments: { command: "sleep 20" } });
      let finishGrant: (() => boolean) | undefined;
      const grantTarget = path.join(cwd, "grant.txt");
      if (scenario === "research-bash-grant") {
        fs.writeFileSync(grantTarget, "before");
        requests.unshift(
          {
            name: "bash",
            arguments: { command: `echo granted > ${grantTarget}` },
          },
          { name: "bash", arguments: { command: "cat grant.txt" } },
        );
      }
      if (scenario === "research-bash-lost")
        requests.unshift(
          { name: "bash", arguments: { command: "echo first" } },
          { name: "bash", arguments: { command: "echo forbidden" } },
        );
      if (scenario === "parallel-research")
        requests.unshift(
          { name: "bash", arguments: { command: "sleep 1; echo done" } },
          { name: "bash", arguments: { command: "post-block" } },
        );
      if (
        scenario === "create-restore-refused" ||
        scenario === "research-takeover" ||
        scenario === "research-reselected"
      )
        requests.unshift({
          name: "bash",
          arguments: { command: "echo ready" },
        });
      if (research)
        requests.unshift(
          request,
          {
            name: "bash",
            arguments: {
              command:
                "sed -n '1p' $(find . -name sandbox.json | head -1) | rg enabled | tail -1",
            },
          },
          review,
          { name: "update_goal", arguments: { status: "complete" } },
          {
            name: "subagent",
            arguments: { agent: "opsx-worker", task: "implement" },
          },
        );
      if (scenario === "named-create")
        requests.unshift({
          ...request,
          arguments: { ...request.arguments, changeId: "wrong-id" },
        });
      else if (scenario === "duplicate") requests.push(request);
      else if (runningSwitch) {
        requests[0] = { name: "bash", arguments: { command: "sleep 20" } };
      } else if (grantExplore) {
        requests.splice(0, 0, {
          name: "write",
          arguments: { path: GRANTED_EXPLORE_FILE, content: "explicit grant" },
        });
        requests.push(
          review,
          { name: "update_goal", arguments: { status: "complete" } },
          {
            name: "subagent",
            arguments: { agent: "opsx-worker", task: "Implement the fixture" },
          },
        );
      } else if (explores) {
        requests.push(review);
        requests.splice(
          0,
          0,
          {
            name: "bash",
            arguments: {
              command: "git diff --no-index -- /dev/null /dev/null",
            },
          },
          { name: "bash", arguments: { command: "touch exploration-wrote" } },
        );
      } else if (scenario === "success") requests.push(...writes, review);
      else if (scenario === "named-review") requests[0] = review;
      const reviewRequests: SubagentDelegationRequest[] = [];
      runtime.registerProvider("fixture-create", {
        api: "fixture-create",
        ...(scenario === "auth-retry" || scenario === "explore-auth-failed"
          ? {}
          : { apiKey: "local-only" }),
        baseUrl: "http://127.0.0.1:1/not-used",
        models: [
          {
            id: "local",
            name: "Creation fixture",
            reasoning: false,
            api: "fixture-create",
            input: ["text"],
            output: ["text" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 64000,
            maxTokens: 512,
          },
        ],
        streamSimple(model, context) {
          if (
            scenario.startsWith("explore-plan-") ||
            handoff ||
            checkPrefix ||
            auto ||
            scenario.startsWith("explore-queued")
          )
            snapshots.push(structuredClone(context.messages));
          if (!calls) firstInput = JSON.stringify(context.messages);
          if (
            ["explore", "explore-active", "explore-paused"].includes(scenario)
          ) {
            const instructions = context.messages.filter((message) =>
              JSON.stringify(message.content).includes(
                "Ground in the CLI first",
              ),
            );
            expect(instructions).toHaveLength(starts.length);
            expect(instructions[0]?.role).toBe("user");
            const body = JSON.stringify(instructions[0]?.content);
            for (const phrase of [
              "only to this exploration and its tool calls",
              "do not apply to subsequent requests",
              "Do not create an OpenSpec change during exploration, even if Sandbox permits writing to openspec/.",
              "openspec list --json",
              "no OpenSpec root",
              "summarize them back",
              "trade-offs",
              "distinguish observed behavior",
            ])
              expect(body).toContain(phrase);
            expect(
              JSON.stringify(
                context.messages.filter((m) => m.role === "system"),
              ),
            ).not.toMatch(
              /OpenSpec exploration:|Do not create an OpenSpec change during exploration/,
            );
          }
          if (handoff || explores || research || scenario === "research-retry")
            providerPolicies.push(
              getSandboxService(manager.getSessionId())?.getPolicySnapshot()
                .selectedProfile,
            );
          const retry = scenario === "research-retry" && calls === 1;
          const tool =
            requests[
              scenario === "research-retry" && calls >= 2 ? calls - 1 : calls
            ];
          calls++;
          const stopReason = tool ? "toolUse" : "stop";
          const message: AssistantMessage = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            content: tool
              ? [{ type: "toolCall", id: `fixture-call-${calls}`, ...tool }]
              : [{ type: "text", text: "Fixture finished." }],
            stopReason,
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
          if (scenario === "parallel-research" && calls === 1)
            message.content.push({
              type: "toolCall",
              id: "concurrent-create",
              ...request,
            });
          const stream = createAssistantMessageEventStream();
          if (retry) {
            message.content = [];
            message.stopReason = "error";
            message.errorMessage = "503 Service Unavailable";
            stream.push({ type: "error", reason: "error", error: message });
          } else stream.push({ type: "done", reason: stopReason, message });
          stream.end(message);
          return stream;
        },
      });
      let beforeExplore: ReturnType<typeof snapshot> | undefined;
      const errors: string[] = [];
      const starts: string[] = [];
      const providerPolicies: (string | undefined)[] = [];
      const results: Array<{ tool: string; error: boolean; output: string }> =
        [];
      let releasePlanning: (() => Promise<boolean>) | undefined;
      let planning: (() => string | undefined) | undefined;
      let replay:
        | Parameters<
            import("@earendil-works/pi-coding-agent").ExtensionAPI["sendMessage"]
          >[0]
        | undefined;
      let userDelivery: Promise<void> | undefined;
      let replayUser:
        | ((
            next: Pick<typeof sdk.AgentSession.prototype, "sendUserMessage">,
          ) => Promise<void>)
        | undefined;
      let signalSelection!: () => void;
      const loaderOptions = {
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths:
          scenario === "explore-bash-missing" ? [] : [sandboxEntry],
        extensionFactories: [
          ...(nativeGoal || focusedExplore || grantExplore || research
            ? [
                (
                  pi: import("@earendil-works/pi-coding-agent").ExtensionAPI,
                ) => {
                  const core = createGoalCore(pi);
                  registerGoalCommands(core);
                  registerGoalEvents(core);
                  registerGoalTools(core);
                  if (auto)
                    pi.on("agent_settled", (e, ctx) => {
                      const g = core.state.goal;
                      if (!g) return;
                      nativeRuns.push([
                        e.aborted,
                        g.status,
                        g.scheduler?.used,
                        g.usage.tokensUsed,
                      ]);
                      core.pauseActiveGoal(ctx);
                    });
                  pi.registerCommand("fixture-focus", {
                    description: "Create a native fixture goal",
                    async handler(_args, ctx) {
                      core.lifecycle.create(
                        {
                          objective: "Fixture goal",
                          autoContinue: auto,
                          sisyphus: false,
                        },
                        ctx,
                        auto,
                      );
                    },
                  });
                },
              ]
            : []),
          (pi: import("@earendil-works/pi-coding-agent").ExtensionAPI) => {
            pi.on("session_start", () => {
              bashSource = pi.getAllTools().find(({ name }) => name === "bash")
                ?.sourceInfo.path;
            });
            if (grantExplore || research) {
              pi.registerTool({
                name: "subagent",
                label: "Fixture Subagent",
                description: "Detect delegation past the OPSX guard.",
                parameters: obj({ agent: str(), task: str() }),
                async execute() {
                  delegated++;
                  throw new Error("Unexpected delegation");
                },
              });
            }
            if (scenario === "research-bash-grant")
              pi.on("tool_call", (event) => {
                if (event.toolCallId === "fixture-call-1")
                  finishGrant = installSessionGrantUI(
                    host.session.extensionRunner,
                  );
              });
            if (scenario === "stale-handoff")
              pi.on("tool_call", async (event, ctx) => {
                if (event.toolName === "bash" && event.parentToolCallId) {
                  const service = await loadVersionedSandboxService(
                    ctx.sessionManager.getSessionId(),
                  );
                  await service.setProfile("operator");
                }
              });
            if (scenario === "success" || checkPrefix)
              pi.on("resources_discover", createResourcesDiscoverHandler(pi));
            if (scenario === "success" || blocked) {
              pi.on("tool_call", (event) => {
                if (
                  event.toolName === "bash" &&
                  event.parentToolCallId &&
                  typeof event.input.command === "string"
                )
                  creationCommands.push(event.input.command);
              });
            }
            if (runningSwitch || scenario === "research-abort")
              pi.on("tool_call", (event) => {
                if (event.toolName === "bash") beginSwitch();
              });
            if (focusedExplore) {
              const send = pi.sendMessage.bind(pi);
              pi.sendMessage = (message, options) => {
                if (message.customType === "pi-openspec-x/explore-input") {
                  expect(
                    getGoalWorkflowControl(
                      manager.getSessionId(),
                    )?.getFocus?.(),
                  ).toBeNull();
                  beforeExplore = snapshot();
                }
                send(message, options);
              };
            }
            if (scenario === "explore-input-handled") {
              pi.on("input", (event) => {
                if (event.source === "extension") return { action: "handled" };
              });
            }
            if (handoff || explores || scenario === "activation-lost") {
              pi.sendUserMessage = (content, options) => {
                if (scenario === "explore-switch-before-delivery") {
                  const runInLaunch = AsyncLocalStorage.snapshot();
                  replayUser = (next) =>
                    runInLaunch(() => next.sendUserMessage(content, options));
                } else {
                  // Observe completion of Pi's fire-and-forget user submission.
                  userDelivery = host.session.sendUserMessage(content, options);
                }
              };
            }
            if (
              scenario === "switched" ||
              scenario === "explore-switch-before-delivery"
            ) {
              const switchingExplore =
                scenario === "explore-switch-before-delivery";
              if (!switchingExplore) {
                const send = pi.sendMessage.bind(pi);
                pi.sendMessage = (message, options) => {
                  if (
                    !replay &&
                    message.customType === "pi-openspec-x/plan-create-start"
                  )
                    replay = message;
                  else send(message, options);
                };
              }
              pi.registerCommand("fixture-switch", {
                description:
                  "Replace the session before delivering the old launch input.",
                async handler(_args, ctx) {
                  const oldId = ctx.sessionManager.getSessionId();
                  const sandbox = switchingExplore
                    ? await loadVersionedSandboxService(oldId)
                    : undefined;
                  expect(sandbox?.getProfile()).toBe(
                    switchingExplore ? "operator" : undefined,
                  );
                  const result = await ctx.newSession({
                    withSession: async (next) => {
                      expect(sandbox?.getProfile()).toBe(
                        switchingExplore ? "operator" : undefined,
                      );
                      expect(next.sessionManager.getSessionId()).not.toBe(
                        oldId,
                      );
                      if (switchingExplore) {
                        expect(replayUser).toBeDefined();
                        await replayUser!(next);
                      } else {
                        expect(replay).toBeDefined();
                        await next.sendMessage(replay!, { triggerTurn: true });
                      }
                    },
                  });
                  expect(result.cancelled).toBe(false);
                },
              });
            }
            let ownerSession: string | null = null;
            const unregisterResponder =
              registerSupervisorResponderEventListener(pi, () => ownerSession);
            pi.on("session_start", (_event, ctx) => {
              ownerSession = ctx.sessionManager.getSessionId();
            });
            pi.on("session_shutdown", () => unregisterResponder());
            const planner = registerPlanEntry(pi);
            if (scenario.startsWith("explore-existing-planner"))
              pi.events.on("pi-sandbox:profile-changed:v1", () => {
                changedProfiles.push(
                  getSandboxService(manager.getSessionId())?.getProfile(),
                );
              });
            registerNativePlanReviewTool(pi, planner);
            pi.events.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (event) => {
              const request = event as SubagentDelegationRequest;
              reviewRequests.push(request);
              pi.events.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
                requestId: request.requestId,
                ownerRunId: request.ownerRunId,
                nodeId: request.nodeId,
                runId: "fixture-native-review",
                status: "completed",
                exitCode: 0,
                agent: request.agent,
                result: {
                  kind: "structured",
                  value: {
                    summary: "Fixture reviewed",
                    verdict: "OKAY",
                    issues: [],
                  },
                },
              });
            });
            let cancel = scenario === "cancelled";
            const planNew = registerPlanCreate(
              pi,
              planner,
              registerImplementationEntry(pi, planner).assertAgentCreation,
            );
            signalSelection = () =>
              pi.events.emit("pi-sandbox:profile-changed:v1", {
                sessionId: manager.getSessionId(),
              });
            const explore = registerFlowExplore(pi, planner);
            planner.explore = explore;
            registerFlowCommand(pi, {
              explore: explore.start,
              exploreTransition: explore.isTransitioning,
              planNew,
              selectChange: registerFlowChangeSelection(
                pi,
                createCurrentChangeReader(pi, planner),
              ),
              isActivePlan: (ctx, id) => {
                const activity = planner.observeActivity(ctx);
                return activity?.mode === "plan" && activity.changeId === id;
              },
              status: createProjectFlowStatus(planner),
              plan: (id, ctx, agentPlanning) =>
                planner.start(id, ctx, undefined, agentPlanning),
              implement: () => {
                implementationAttempts++;
                throw new Error("Unexpected implementation start");
              },
            });
            if (scenario === "parallel-research")
              pi.on("tool_call", (event) => {
                if (
                  event.toolName === "bash" &&
                  event.input.command === "post-block"
                )
                  return { block: true, reason: "fixture blocked later" };
              });
            if (scenario === "parallel-research")
              pi.on("tool_call", async (event) => {
                if (event.toolName !== "bash" || !event.parentToolCallId)
                  return;
                const runner = host.session.extensionRunner;
                const wrongParent = await runner.emitToolCall({
                  ...event,
                  parentToolCallId: "other",
                });
                const wrongCommand = await runner.emitToolCall({
                  ...event,
                  input: { command: "echo wrong" },
                });
                if (!wrongParent?.block || !wrongCommand?.block)
                  throw new Error("Unbound creation command allowed");
                creationCommands.push(String(event.input.command));
              });
            pi.on("before_agent_start", (event) => {
              if (scenario === "explore" && "prompt" in event)
                return {
                  message: {
                    customType: "fixture-first-prompt-memory",
                    content: `Memory for: ${event.prompt}`,
                    display: false,
                  },
                };
            });
            pi.on("before_agent_start", (event, ctx) => {
              starts.push(
                "message" in event
                  ? String(event.message.content)
                  : event.prompt,
              );
              planning = () => planner.planning(ctx)?.changeId;
              releasePlanning = () => planner.release(ctx);
              if (
                scenario === "explore-interrupted" &&
                !calls &&
                starts.length === 1
              )
                ctx.abort();
              if (cancel) {
                cancel = false;
                ctx.abort();
              }
            });
            pi.on("tool_result", async (event, ctx) => {
              if (
                scenario.startsWith("explore-queued") &&
                event.toolCallId === "fixture-call-1"
              ) {
                await host.session.followUp("Queued discussion");
                if (scenario === "explore-queued-lost") {
                  const tools = pi.getAllTools();
                  pi.getAllTools = () => tools.filter((t) => t.name !== "bash");
                }
              }
              if (
                (scenario === "explore-plan-busy" || busyResearch) &&
                event.toolName === "bash" &&
                !event.parentToolCallId
              ) {
                await host.session.prompt("/opsx:flow plan --agent new-change");
                await host.session.prompt("/opsx:flow plan new-change");
              }
              if (
                handoff &&
                event.toolName === "bash" &&
                event.parentToolCallId &&
                !event.isError
              ) {
                if (scenario === "handoff-rollback") {
                  const config = path.join(agentDir, "sandbox.json");
                  const fixture = JSON.parse(fs.readFileSync(config, "utf8"));
                  delete fixture.profiles.operator;
                  fs.writeFileSync(config, JSON.stringify(fixture));
                  fs.mkdirSync(path.join(directory, "requirements.md"));
                }
                if (scenario === "handoff-skeleton")
                  fs.mkdirSync(path.join(directory, "requirements.md"));
                if (scenario === "handoff-changed")
                  await (
                    await loadVersionedSandboxService(
                      ctx.sessionManager.getSessionId(),
                    )
                  ).setProfile(undefined);
              }
              if (
                scenario === "handoff-failed" &&
                event.toolName === CREATE_PLAN_CHANGE
              )
                await host.session.followUp("After failure");
              if (
                scenario === "handoff-approved" &&
                event.toolName === CREATE_PLAN_CHANGE &&
                !event.isError
              )
                await host.session.followUp("After activation");
              if (
                scenario === "handoff-recovery" &&
                event.toolName === CREATE_PLAN_CHANGE
              ) {
                const config = path.join(agentDir, "sandbox.json");
                const fixture = JSON.parse(fs.readFileSync(config, "utf8"));
                fixture.profiles["opsx-explore"] = {
                  filesystem: { allowWrite: "bad" },
                };
                fs.writeFileSync(config, JSON.stringify(fixture));
              }
              if (event.toolCallId === "fixture-call-1") {
                if (finishGrant) expect(finishGrant()).toBe(true);
                if (scenario === "research-bash-lost") {
                  const tools = pi.getAllTools();
                  pi.getAllTools = () =>
                    tools.filter((tool) => tool.name !== "bash");
                }
              }
              if (
                grantExplore &&
                event.toolCallId === "fixture-call-1" &&
                event.toolName === "write" &&
                !event.isError
              ) {
                await host.session.prompt(
                  "/opsx:flow implement --direct new-change",
                );
              }
              if (
                (scenario === "research-takeover" ||
                  scenario === "research-reselected") &&
                event.toolCallId === "fixture-call-1"
              ) {
                const service = await loadVersionedSandboxService(
                  ctx.sessionManager.getSessionId(),
                );
                await service.setProfile("operator");
                if (scenario === "research-reselected") {
                  const file = path.join(agentDir, "sandbox.json");
                  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
                  cfg.profiles["opsx-explore"] = {
                    filesystem: { allowWrite: [cwd] },
                  };
                  fs.writeFileSync(file, JSON.stringify(cfg));
                  expect((await service.setProfile("opsx-explore")).ok).toBe(
                    true,
                  );
                }
              }
              if (
                (scenario === "explore-restore-refused" ||
                  scenario === "create-restore-refused") &&
                event.toolCallId === "fixture-call-1"
              ) {
                const config = path.join(agentDir, "sandbox.json");
                const fixture = JSON.parse(fs.readFileSync(config, "utf8"));
                delete fixture.profiles.operator;
                fs.writeFileSync(config, JSON.stringify(fixture));
              }
              if (
                event.toolCallId === "fixture-call-1" &&
                (scenario === "explore-profile-changed" ||
                  scenario === "explore-profile-reapplied")
              ) {
                const service = await loadVersionedSandboxService(
                  ctx.sessionManager.getSessionId(),
                );
                await service.setProfile(
                  scenario === "explore-profile-changed"
                    ? undefined
                    : "opsx-explore",
                );
              }
              if (
                scenario === "activation-lost" &&
                event.toolName === "bash" &&
                event.parentToolCallId &&
                !event.isError
              ) {
                const service = await loadVersionedSandboxService(
                  ctx.sessionManager.getSessionId(),
                );
                await service.setProfile(undefined);
              }
              results.push({
                tool: event.toolName,
                error: event.isError,
                output: JSON.stringify(event.content),
              });
            });
          },
        ],
      };
      const host = await sdk.createAgentSessionRuntime(
        async (target) => {
          const services = await sdk.createAgentSessionServices({
            cwd,
            agentDir,
            modelRuntime: runtime,
            resourceLoaderOptions: loaderOptions,
            settingsManager: sdk.SettingsManager.inMemory({
              retry: {
                enabled: scenario === "research-retry",
                baseDelayMs: 1,
                maxRetries: 1,
              },
              compaction: { enabled: false },
            }),
          });
          const result = await sdk.createAgentSessionFromServices({
            services,
            ...(foreignBash
              ? {
                  customTools: [
                    {
                      name: "bash",
                      label: "External Bash",
                      description:
                        "Bash from another source, not the Sandbox extension.",
                      parameters: obj({ command: str() }),
                      async execute() {
                        throw new Error(
                          "External Bash must not run in explore",
                        );
                      },
                    },
                  ],
                }
              : {}),
            model: runtime.getModel("fixture-create", "local"),
            sessionManager: target.sessionManager,
            sessionStartEvent: target.sessionStartEvent,
            tools: [
              "bash",
              "write",
              CREATE_PLAN_CHANGE,
              OPSX_REVIEW_SPEC_TOOL,
              ...((focusedExplore && scenario !== "explore-active") ||
              grantExplore ||
              research
                ? ["update_goal"]
                : []),
              ...(grantExplore || research ? ["subagent"] : []),
            ],
          });
          return { ...result, services, diagnostics: services.diagnostics };
        },
        { cwd, agentDir, sessionManager: manager },
      );
      let dismissPicker = scenario === "success";
      const pickerNotifications: string[] = [];
      const bind = async (session: typeof host.session) => {
        await session.bindExtensions({
          mode: "print",
          onError: (error) => errors.push(error.error),
          abortHandler: () => {
            void session.abort();
          },
          commandContextActions: {
            newSession: (options) => host.newSession(options),
            waitForIdle: () => session.waitForIdle(),
            fork: (id, options) => host.fork(id, options),
            navigateTree: (id, options) => session.navigateTree(id, options),
            switchSession: (file, options) => host.switchSession(file, options),
            reload: async () => {
              throw new Error("Reload is not part of this fixture.");
            },
          },
        });
        if (
          !explores &&
          scenario !== "ordinary" &&
          scenario !== "named-review"
        ) {
          const runner = session.extensionRunner;
          runner.setUIContext(
            {
              ...runner.getUIContext(),
              notify: (text) => {
                pickerNotifications.push(text);
              },
              async input() {
                return "clarify";
              },
              async confirm(title) {
                expect(title).toBe("无法准备 OPSX Schema");
                return scenario === "fallback";
              },
              async select(title, options) {
                if (title.includes("requirements.md")) {
                  if (scenario === "handoff-baseline") {
                    const service = await loadVersionedSandboxService(
                      manager.getSessionId(),
                    );
                    expect(service.getProfile()).toBe("opsx-explore");
                    await service.setProfile("operator");
                    return "取消";
                  }
                  if (scenario === "blocked-confirm") seedBinding();
                  if (research && calls === 1) return "提供反馈";
                  return scenario === "refuse-body" ||
                    scenario === "handoff-refused"
                    ? "取消"
                    : "确认写入";
                }
                expect(title).toBe("Select an OpenSpec change");
                expect(options.slice(0, 2)).toEqual([
                  "Cancel",
                  "Create a new change",
                ]);
                if (dismissPicker) {
                  dismissPicker = false;
                  return undefined;
                }
                return "Create a new change";
              },
            },
            "rpc",
          );
        }
      };
      host.setRebindSession(bind);
      try {
        await bind(host.session);
        const notices: string[] = [];
        if (scenario === "explore-restore-refused") {
          const runner = host.session.extensionRunner;
          runner.setUIContext(
            {
              ...runner.getUIContext(),
              notify: (message) => {
                notices.push(message);
              },
            },
            "rpc",
          );
        }
        const sandbox =
          scenario === "explore-bash-missing"
            ? undefined
            : await loadVersionedSandboxService(manager.getSessionId());
        if (sandbox) {
          const peer = (await import(
            /* @vite-ignore */ sandboxEntry
          )) as typeof import("@xzzpig/pi-sandbox");
          peer.registerSandboxProfiles(buildSandboxProfiles());
          if (
            explores ||
            scenario === "research-retry" ||
            scenario === "research-abort" ||
            scenario === "parallel-research" ||
            scenario === "create-restore-refused"
          )
            expect((await sandbox.setProfile("operator")).ok).toBe(true);
        }
        if (scenario === "explore-delayed") {
          const session = host.session;
          requests.length = 0;
          // Model Sandbox exposing a tentative name before its async refresh
          // settles. The real host still delivers settled, input and context.
          const sid = manager.getSessionId();
          const original = sandbox!;
          const initial = original.getPolicySnapshot();
          let applied = initial.selectedProfile,
            generation = initial.generation;
          let pendingName: string | undefined,
            failed = false;
          let rollback!: () => void;
          const delayed = new Promise<void>((resolve) => {
            rollback = resolve;
          });
          const svc = {
            ...original,
            getProfile: () => pendingName ?? applied,
            getPolicySnapshot: () => {
              const actual = {
                ...initial,
                selectedProfile: applied,
                generation,
              };
              return pendingName || failed
                ? {
                    ...actual,
                    selectedProfile: pendingName ?? actual.selectedProfile,
                    initialized: false,
                    filesystemEnforced: false,
                  }
                : actual;
            },
            async setProfile(name: string | undefined) {
              if (name !== "operator") {
                failed = false;
                applied = name;
                generation++;
                signalSelection();
                return { ok: true };
              }
              pendingName = name;
              await delayed;
              pendingName = undefined;
              failed = true;
              signalSelection();
              return { ok: false };
            },
          };
          const dispose = registerSandboxService(sid, svc);
          try {
            await session.prompt("/opsx:flow explore Temporary profile");
            await userDelivery;
            await session.waitForIdle();
            const pending = svc.setProfile("operator");
            expect(svc.getProfile()).toBe("operator");
            await session.extensionRunner.emit({
              type: "agent_settled",
              aborted: false,
            });
            rollback();
            expect((await pending).ok).toBe(false);
            expect(svc.getProfile()).toBe("opsx-explore");
            expect(svc.getPolicySnapshot().filesystemEnforced).toBe(false);
            await session.prompt("Without isolation");
            expect(calls).toBe(1);
            expect((await svc.setProfile("opsx-explore")).ok).toBe(true);
            await session.prompt("After recovery");
            expect(calls).toBe(2);
            expect(
              manager
                .getBranch()
                .filter(
                  (r) =>
                    r.type === "custom_message" &&
                    r.customType === "pi-openspec-x/explore-instructions",
                ),
            ).toHaveLength(2);
          } finally {
            dispose();
            registerSandboxService(sid, original);
          }
          return;
        }
        if (scenario.startsWith("explore-plan-")) {
          const session = host.session;
          requests.length = scenario === "explore-plan-busy" ? 1 : 0;
          await session.prompt("/opsx:flow explore Before plan");
          await userDelivery;
          await session.waitForIdle();
          if (scenario !== "explore-plan-busy") {
            expect(sandbox?.getProfile()).toBe("opsx-explore");
            await session.prompt("/opsx:flow status");
            expect(sandbox?.getProfile()).toBe("opsx-explore");
            if (scenario === "explore-plan-aborted") {
              const config = path.join(agentDir, "sandbox.json");
              const fixture = JSON.parse(fs.readFileSync(config, "utf8"));
              fixture.profiles["opsx-planner"] = {
                filesystem: { allowWrite: "bad" },
              };
              fs.writeFileSync(config, JSON.stringify(fixture));
              await session.prompt("/opsx:flow plan new-change");
              await userDelivery;
              await session.waitForIdle();
              expect(sandbox?.getProfile()).toBe("opsx-explore");
              await session.prompt("After rejected startup");
              const history = snapshots.at(-1)!;
              expect(JSON.stringify(history)).toContain("OPSX PLAN START");
              expect(JSON.stringify(history)).toContain(
                "After rejected startup",
              );
              expect(
                JSON.stringify(history).split("OpenSpec exploration: discuss"),
              ).toHaveLength(3);
              expect(JSON.stringify(history.at(-1))).toContain(
                "OpenSpec exploration: discuss",
              );
              return;
            }
            if (scenario === "explore-plan-reject") {
              const runner = session.extensionRunner;
              runner.setUIContext(
                { ...runner.getUIContext(), select: async () => undefined },
                "rpc",
              );
              await session.prompt("/opsx:flow plan");
              expect(sandbox?.getProfile()).toBe("opsx-explore");
              await session.prompt("Still exploring");
              expect(
                JSON.stringify(snapshots.at(-1)).split(
                  "Ground in the CLI first",
                ),
              ).toHaveLength(3);
              return;
            }
            await session.prompt("/opsx:flow plan --agent new-change");
            await session.waitForIdle();
          }
          expect(
            providerPolicies.at(-1),
            JSON.stringify(manager.getBranch().slice(-2)).slice(-300),
          ).toBe("opsx-planner");
          expect(
            JSON.stringify(snapshots.at(-1)).split(
              "OpenSpec exploration: discuss",
            ),
          ).toHaveLength(2);
          expect(await releasePlanning?.()).toBe(true);
          expect(sandbox?.getProfile()).toBe("operator");
          return;
        }
        if (busyResearch) {
          const session = host.session;
          await sandbox!.setProfile("operator");
          requests.length = 0;
          if (scenario === "handoff-busy-research") {
            await session.prompt("/opsx:flow explore Before research");
            await userDelivery;
            await session.waitForIdle();
          }
          requests[calls] = {
            name: "bash",
            arguments: { command: "echo research" },
          };
          await session.prompt("/opsx:flow plan fresh-plan");
          await session.waitForIdle();
          expect(providerPolicies.slice(-3)).toEqual([
            "opsx-explore",
            "opsx-explore",
            "opsx-planner",
          ]);
          expect(planning?.()).toBe("new-change");
          expect(JSON.stringify(snapshots.at(-1))).toContain("OPSX PLAN START");
          expect(await releasePlanning?.()).toBe(true);
          expect(sandbox?.getProfile()).toBe("operator");
          return;
        }
        if (handoff) {
          const session = host.session;
          await sandbox!.setProfile("operator");
          requests.length = 0;
          await session.prompt("/opsx:flow explore Before creation");
          await userDelivery;
          await session.waitForIdle();
          expect(sandbox?.getProfile()).toBe("opsx-explore");
          requests[calls] = request;
          if (scenario === "handoff-approved")
            requests[calls + 2] = {
              name: "bash",
              arguments: { command: "echo planner-query-ok" },
            };
          if (scenario === "handoff-recovery") fs.mkdirSync(directory);
          if (scenario === "handoff-failed") {
            fs.mkdirSync(directory);
            requests[calls + 2] = review;
          }
          await session.prompt("/opsx:flow plan");
          await session.waitForIdle();
          if (scenario === "handoff-baseline") {
            expect(sandbox?.getProfile()).toBe("operator");
            await session.prompt("Manual exit");
            expect(providerPolicies.at(-1)).toBe("operator");
            expect(
              JSON.stringify(snapshots.at(-1)).split(
                "OpenSpec exploration: discuss",
              ),
            ).toHaveLength(2);
            return;
          }
          if (
            scenario === "handoff-recovery" ||
            scenario === "handoff-rollback"
          ) {
            if (scenario === "handoff-rollback") {
              expect(sandbox?.getProfile()).toBe("opsx-planner");
              expect(pickerNotifications.join(" ")).toContain(
                "Target policy cleanup",
              );
            }
            const before = calls;
            await session.prompt("No unprotected request");
            expect(calls, JSON.stringify(pickerNotifications)).toBe(before);
            expect(pickerNotifications.join(" ")).toContain("recovery failed");
            if (scenario === "handoff-rollback") {
              const residual = sandbox!.getPolicySnapshot();
              expect((await sandbox!.setProfile("missing")).ok).toBe(false);
              expect(sandbox!.getPolicySnapshot()).toEqual(residual);
              await session.prompt("Still blocked after invalid selection");
              expect(calls).toBe(before);
              expect((await sandbox!.setProfile(undefined)).ok).toBe(true);
              await session.prompt("After verified manual selection");
              expect(calls).toBe(before + 1);
              expect(providerPolicies.at(-1)).toBeUndefined();
            }
            return;
          }
          const approved = scenario === "handoff-approved";
          const changed = scenario === "handoff-changed";
          const creation = results.find((r) => r.tool === CREATE_PLAN_CHANGE);
          if (scenario === "handoff-refused")
            expect(creation?.output).toContain("已取消");
          else expect(creation?.error).toBe(!approved);
          if (scenario === "handoff-skeleton")
            expect(fs.existsSync(path.join(directory, ".openspec.yaml"))).toBe(
              true,
            );
          const expected = approved
            ? "opsx-planner"
            : changed
              ? undefined
              : "opsx-explore";
          expect(sandbox?.getProfile()).toBe(expected);
          if (approved) {
            const first = snapshots.findIndex((ms) =>
              JSON.stringify(ms).includes("After activation"),
            );
            expect(first).toBeGreaterThan(0);
            expect(providerPolicies[first]).toBe("opsx-planner");
            expect(
              JSON.stringify(snapshots[first]).split(
                "OpenSpec exploration: discuss",
              ),
            ).toHaveLength(2);
            const query = results.findLast((r) => r.tool === "bash");
            expect(query?.output).toContain("planner-query-ok");
            expect(query?.error).toBe(false);
          }
          if (scenario === "handoff-failed") {
            expectBlockedWorkflowTool(
              manager.getBranch(),
              OPSX_REVIEW_SPEC_TOOL,
            );
            const first = snapshots.findIndex((ms) =>
              JSON.stringify(ms).includes("After failure"),
            );
            expect(first).toBeGreaterThan(0);
            expect(providerPolicies[first]).toBe("opsx-explore");
            const seen = (i: number) =>
              JSON.stringify(snapshots[i]).split(
                "OpenSpec exploration: discuss",
              ).length - 1;
            expect([seen(first - 1), seen(first), seen(first + 1)]).toEqual([
              1, 2, 2,
            ]);
            expect(
              snapshots[first + 1]?.slice(0, snapshots[first]!.length),
            ).toStrictEqual(snapshots[first]);
            expect(providerPolicies.at(-1)).toBe("opsx-explore");
          }
          const notes = () =>
            JSON.stringify(snapshots.at(-1)).split("Ground in the CLI first")
              .length - 1;
          const prior = notes();
          await session.prompt("After creation");
          expect(notes()).toBe(prior + Number(!approved && !changed));
          expect(providerPolicies.at(-1)).toBe(expected);
          if (approved) {
            expect(await releasePlanning?.()).toBe(true);
            expect(sandbox?.getProfile()).toBe("operator");
          }
          return;
        }
        if (auto) {
          requests.length = 0;
          const session = host.session;
          if (scenario === "explore-native") {
            await session.prompt("/opsx:flow explore Before native");
            await userDelivery;
            await session.waitForIdle();
          }
          await session.prompt("/fixture-focus");
          const before = calls;
          await session.prompt("/goal-focus");
          await vi.waitFor(() => expect(nativeRuns).toHaveLength(1), {
            timeout: 4000,
          });
          await session.waitForIdle();
          expect(calls).toBe(before + 1);
          expect(nativeRuns).toEqual([[false, "active", 1, 2]]);
          expect(
            JSON.stringify(snapshots.at(-1)).split("Ground in the CLI first")
              .length - 1,
          ).toBe(before);
          expect(sandbox?.getProfile()).toBe(
            before ? "opsx-explore" : "operator",
          );
          return;
        }
        if (scenario.startsWith("explore-queued")) {
          requests.length = 1;
          requests[2] = review;
          await host.session.prompt("/opsx:flow explore Queue discussion");
          await userDelivery;
          await host.session.waitForIdle();
          expect(starts).toEqual(["Queue discussion"]);
          if (scenario === "explore-queued-lost") {
            expect(JSON.stringify(manager.getBranch())).toContain(
              "Queued discussion",
            );
            expect(JSON.stringify(snapshots)).not.toContain(
              "Queued discussion",
            );
            expect(snapshots.length).toBe(2);
            return;
          }
          expect(
            snapshots.map(
              (messages) =>
                JSON.stringify(messages).split("Ground in the CLI first")
                  .length - 1,
            ),
          ).toEqual([1, 1, 2, 2]);
          expect(JSON.stringify(snapshots[2])).toContain("Queued discussion");
          expectBlockedWorkflowTool(manager.getBranch(), OPSX_REVIEW_SPEC_TOOL);
          await host.session.extensionRunner.emit({
            type: "session_tree",
            oldLeafId: null,
            newLeafId: null,
          });
          expect(sandbox?.getProfile()).toBe("operator");
          await host.session.prompt("After tree");
          expect(providerPolicies.at(-1)).toBe("operator");
          await host.session.prompt("/opsx:flow explore Before shutdown");
          await userDelivery;
          await host.session.waitForIdle();
          expect(sandbox?.getProfile()).toBe("opsx-explore");
          await host.session.extensionRunner.emit({
            type: "session_shutdown",
            reason: "reload",
          });
          expect(sandbox?.getProfile()).toBe("operator");
          await host.session.extensionRunner.emit({
            type: "session_start",
            reason: "reload",
          });
          await host.session.prompt("After restart");
          expect(providerPolicies.at(-1)).toBe("operator");
          return;
        }
        if (checkPrefix) {
          const session = host.session;
          const skills = () =>
            session.resourceLoader
              .getSkills()
              .skills.map(({ name, description, filePath }) => ({
                name,
                description,
                filePath,
              }));
          const frozen = skills();
          expect(frozen).toHaveLength(5);
          requests.length = 0;
          const history = ["alpha", "beta"].map(
            (label) => `${label}:` + label.padEnd(8, ".").repeat(1024),
          );
          for (const turn of history) await session.prompt(turn);
          await session.prompt("Baseline");
          const baseline = snapshots.at(-1)!;
          for (const turn of history)
            expect(JSON.stringify(baseline)).toContain(turn);
          const system = baseline.filter((m) => m.role === "system");
          expect(JSON.stringify(system)).toContain("openspec-explore");
          expect(
            system.some((m) =>
              m.toolsAdded?.some((tool) => tool.name === "bash"),
            ),
          ).toBe(true);
          const explore = async (topic: string) => {
            await session.prompt(`/opsx:flow explore ${topic}`);
            await userDelivery;
            await session.waitForIdle();
            expect(sandbox!.getProfile()).toBe("opsx-explore");
          };
          const topic = "Compare  alternatives";
          requests[calls] = {
            name: "bash",
            arguments: { command: "echo prefix-probe" },
          };
          await explore(topic);
          await session.prompt("Ordinary follow-up");
          await explore("Another exploration");
          await sandbox!.setProfile("operator");
          await session.prompt("Outside explore");
          expect(providerPolicies.slice(2)).toEqual([
            "operator",
            "opsx-explore",
            "opsx-explore",
            "opsx-explore",
            "opsx-explore",
            "operator",
          ]);
          expect(skills()).toEqual(frozen);
          const rounds = snapshots.slice(2);
          expect(rounds[2]?.at(-1)?.role).toBe("toolResult");
          for (const [i, current] of rounds.entries()) {
            const previous = rounds[i - 1] ?? [];
            expect(current.slice(0, previous.length)).toStrictEqual(previous);
            expect(current.filter((m) => m.role === "system")).toStrictEqual(
              system,
            );
            const appended = current.slice(previous.length);
            const methods = appended.filter((m) =>
              JSON.stringify(m.content).includes("Ground in the CLI first"),
            );
            expect(methods).toHaveLength([1, 3, 4].includes(i) ? 1 : 0);
          }
          const branch = manager.getBranch();
          const notes = branch.filter(
            (row) =>
              row.type === "custom_message" &&
              row.customType === "pi-openspec-x/explore-instructions",
          );
          expect(notes).toHaveLength(3);
          expect(notes[0]).toMatchObject({
            display: false,
            content: expect.stringContaining("expire when this run ends"),
          });
          const firstTopic = branch.findIndex(
            (row) =>
              row.type === "message" &&
              row.message.role === "user" &&
              JSON.stringify(row.message.content).includes(topic),
          );
          expect(firstTopic).toBeGreaterThan(-1);
          expect(branch.indexOf(notes[0]!)).toBeGreaterThan(firstTopic);
          expect(errors).toEqual([]);
          return;
        }
        if (scenario === "research-abort") {
          await host.session.prompt("/opsx:flow plan");
          await switchReady;
          expect(host.session.isIdle).toBe(false);
          expect(sandbox?.getProfile()).toBe("opsx-explore");
          await host.session.abort();
          await host.session.waitForIdle();
          expect(sandbox?.getProfile()).toBe("operator");
          expect(fs.existsSync(directory)).toBe(false);
          expect(calls).toBe(1);
          await host.session.prompt("/opsx:flow plan");
          await host.session.waitForIdle();
          expect(planning?.()).toBe("new-change");
          expect(await releasePlanning?.()).toBe(true);
          expect(sandbox?.getProfile()).toBe("operator");
          return;
        }
        if (runningSwitch) {
          await host.session.prompt("/opsx:flow explore Path  with  spacing?");
          await switchReady;
          expect(host.session.isIdle).toBe(false);
          expect(sandbox!.getProfile()).toBe("opsx-explore");
          const result = await host.newSession({
            withSession: async (next) => {
              expect(next.sessionManager.getSessionId()).not.toBe(
                manager.getSessionId(),
              );
              expect(sandbox!.getProfile()).toBe("operator");
            },
          });
          expect(result.cancelled).toBe(false);
          await userDelivery;
          expect(calls).toBe(1);
          expect(
            manager
              .getBranch()
              .some(
                (row) =>
                  row.type === "message" &&
                  row.message.role === "assistant" &&
                  row.message.stopReason === "aborted",
              ),
          ).toBe(true);
          expect(errors).toEqual([]);
          return;
        }
        if (grantExplore) {
          const originalGoals = snapshot();
          const originalConfig = fs.readFileSync(
            path.join(agentDir, "sandbox.json"),
            "utf8",
          );
          await grantNativeSessionWrite(
            host.session.extensionRunner,
            host.session,
          );
          await host.session.prompt("/opsx:flow explore Path  with  spacing?");
          await userDelivery;
          await host.session.waitForIdle();
          expect(
            fs.readFileSync(path.join(cwd, GRANTED_EXPLORE_FILE), "utf8"),
          ).toBe("explicit grant");
          expect(providerPolicies).toEqual(
            Array(requests.length + 1).fill("opsx-explore"),
          );
          for (const toolName of [
            CREATE_PLAN_CHANGE,
            OPSX_REVIEW_SPEC_TOOL,
            "update_goal",
            "subagent",
          ]) {
            expectBlockedWorkflowTool(manager.getBranch(), toolName);
          }
          expect(planning?.()).toBeUndefined();
          expect(delegated).toBe(0);
          expect(implementationAttempts).toBe(1);
          expect(JSON.stringify(manager.getBranch())).toContain(
            "Unexpected implementation start",
          );
          expect(reviewRequests).toEqual([]);
          expect(snapshot()).toEqual(originalGoals);
          expect(fs.readdirSync(changes)).toEqual([]);
          expect(
            fs.readFileSync(path.join(agentDir, "sandbox.json"), "utf8"),
          ).toBe(originalConfig);
          expect(sandbox!.getProfile()).toBe("opsx-explore");
          expect(errors).toEqual([]);
          return;
        }
        if (scenario.startsWith("explore-existing-planner")) {
          // Finish the planner's first round with no tools, but keep its mode.
          const exploreRequests = requests.splice(0);
          await host.session.prompt("/opsx:flow plan new-change");
          await userDelivery;
          await host.session.waitForIdle();
          expect(planning?.()).toBe("new-change");
          expect(providerPolicies).toEqual(["opsx-planner"]);
          const before = sandbox!.getPolicySnapshot();
          const beforeFiles = fs.readdirSync(directory).sort();
          const priorBranch = manager.getBranch();
          requests.length = calls;
          requests.push(...exploreRequests);
          // The first provider call was the planner's idle response.
          await host.session.prompt("/opsx:flow explore Path  with  spacing?");
          await userDelivery;
          await host.session.waitForIdle();
          expect(starts.at(-1)).toBe("Path  with  spacing?");
          expect(providerPolicies.slice(1)).toEqual(
            Array(exploreRequests.length + 1).fill("opsx-explore"),
          );
          expect(sandbox!.getProfile()).toBe("opsx-explore");
          expect(sandbox!.getPolicySnapshot().generation).toBeGreaterThan(
            before.generation,
          );
          expect(fs.existsSync(path.join(cwd, "exploration-wrote"))).toBe(
            false,
          );
          expect(fs.readdirSync(directory).sort()).toEqual(beforeFiles);
          const added = manager.getBranch().slice(priorBranch.length);
          expect(
            added.some(
              (row) =>
                row.type === "custom" && row.customType === "active_agent",
            ),
          ).toBe(false);
          expect(reviewRequests).toEqual([]);
          expect(errors).toEqual([]);
          const replacement = scenario.endsWith("-replaced");
          if (replacement) await sandbox!.setProfile(undefined);
          changedProfiles.length = 0;
          const beforeExit = sandbox!.getPolicySnapshot().generation;
          await host.session.extensionRunner.emit({
            type: "session_before_fork",
            entryId: "fixture",
            position: "at",
          });
          expect(sandbox!.getProfile()).toBe(
            replacement ? undefined : "operator",
          );
          expect(changedProfiles).toEqual(replacement ? [] : ["operator"]);
          expect(
            sandbox!.getPolicySnapshot().generation,
          ).toBeGreaterThanOrEqual(beforeExit);
          return;
        }
        if (focusedExplore) {
          const session = host.session;
          await session.prompt("/fixture-focus");
          const control = getGoalWorkflowControl(manager.getSessionId())!;
          if (scenario === "explore-paused") {
            expect(
              await control.request({
                kind: "pause",
                identity: control.getIdentity()!,
                reason: "Exercise paused focus",
              }),
            ).toMatchObject({ ok: true });
          }
          const focus = control.getIdentity()!;
          const original = snapshot();
          if (foreignBash) {
            expect(bashSource).toBe("<sdk:bash>");
            expect(sandbox!.getPolicySnapshot().filesystemEnforced).toBe(true);
          }
          const runner = session.extensionRunner;
          let selections = 0;
          if (scenario !== "explore-headless")
            runner.setUIContext(
              {
                ...runner.getUIContext(),
                async select(title, options) {
                  selections++;
                  expect(title).toContain(focus.goalId);
                  expect(options).toEqual([
                    "Keep focus; do not explore",
                    "Unfocus and continue exploring",
                  ]);
                  expect(calls).toBe(0);
                  expect(control.getIdentity()).toEqual(focus);
                  if (scenario === "explore-keep") return options[0];
                  if (scenario === "explore-dismiss") return undefined;
                  if (scenario === "explore-changed-focus")
                    await session.prompt("/fixture-focus");
                  return options[1];
                },
              },
              "rpc",
            );
          await session.prompt("/opsx:flow explore Path  with  spacing?");
          await session.waitForIdle();
          expect(selections).toBe(scenario === "explore-headless" ? 0 : 1);
          expect(sandbox?.getProfile()).toBe(
            ["explore-active", "explore-paused"].includes(scenario)
              ? "opsx-explore"
              : sandbox
                ? "operator"
                : undefined,
          );
          if (deniedExplore) {
            expect(JSON.stringify(manager.getBranch())).toContain(
              scenario === "explore-bash-missing"
                ? "no sandbox service for this session"
                : "requires effective Sandbox filesystem isolation and Sandbox-managed Bash",
            );
          }
          expect(fs.readdirSync(changes)).toEqual([]);
          expect(reviewRequests).toEqual([]);
          expect(fs.existsSync(path.join(cwd, "exploration-wrote"))).toBe(
            false,
          );
          if (scenario === "explore-active" || scenario === "explore-paused") {
            expect(control.getFocus?.()).toBeNull();
            expect(starts).toEqual(["Path  with  spacing?"]);
            expect(calls).toBeGreaterThan(0);
            expect(beforeExplore).toBeDefined();
            expect(snapshot()).toEqual(beforeExplore);
            expect(
              manager
                .getBranch()
                .filter(
                  (row) =>
                    row.type === "custom" && row.customType === "pi-goal-focus",
                )
                .at(-1),
            ).toMatchObject({
              data: { focusedGoalId: null, reason: "unfocused" },
            });
            expect(JSON.stringify(manager.getBranch())).toContain(
              "OpenSpec exploration does not authorize workflow operations.",
            );
            await session.prompt("/goal-focus");
            const baseline = snapshot();
            const refocused = control.getIdentity();
            const previousCalls = calls;
            const warnings: string[] = [];
            runner.setUIContext(
              {
                ...runner.getUIContext(),
                notify: (message) => {
                  warnings.push(message);
                },
                async select(_title, options) {
                  selections++;
                  if (selections === 2) return options[0];
                  if (selections === 3 && scenario === "explore-active")
                    await session.prompt("/fixture-focus");
                  return options[1];
                },
              },
              "rpc",
            );
            await session.prompt("/opsx:flow explore Declined");
            await session.prompt("Blocked while focused");
            expect(warnings.join(" ")).toContain("/goal-unfocus");
            await session.prompt("/opsx:flow status");
            expect(calls).toBe(previousCalls);
            expect(snapshot()).toEqual(baseline);
            expect(control.getIdentity()).toEqual(refocused);
            await session.prompt("/opsx:flow explore Retry");
            await session.waitForIdle();
            expect(sandbox?.getProfile()).toBe("opsx-explore");
            if (scenario === "explore-active") {
              expect(control.getIdentity()?.goalId).not.toBe(focus.goalId);
              expect(starts).toHaveLength(1);
            } else {
              expect(control.getFocus?.()).toBeNull();
              expect(starts).toEqual(["Path  with  spacing?", "Retry"]);
            }
          } else {
            expect(calls).toBe(0);
            expect(starts).toEqual([]);
            expect(beforeExplore).toBeUndefined();
            if (scenario === "explore-changed-focus")
              expect(control.getIdentity()?.goalId).not.toBe(focus.goalId);
            else {
              expect(control.getIdentity()).toEqual(focus);
              expect(snapshot()).toEqual(original);
            }
            if (scenario === "explore-headless")
              expect(JSON.stringify(manager.getBranch())).toContain(
                "/goal-unfocus manually",
              );
          }
          expect(errors).toEqual([]);
          return;
        }
        if (
          scenario === "explore-input-handled" ||
          scenario === "explore-auth-failed"
        ) {
          const before = sandbox!.getPolicySnapshot();
          const topic = "Path  with  spacing?";
          await host.session.prompt(`/opsx:flow explore ${topic}`);
          if (scenario === "explore-auth-failed") {
            await expect(userDelivery).rejects.toThrow(/No API key found/);
            await runtime.setRuntimeApiKey("fixture-create", "local-only");
          } else {
            await userDelivery;
          }
          expect(calls).toBe(0);
          expect(starts).toEqual([]);
          expect(sandbox!.getPolicySnapshot()).toEqual(before);
          requests.length = 0;
          await host.session.prompt(topic);
          expect(starts).toEqual([topic]);
          expect(firstInput).not.toContain("Ground in the CLI first");
          expect(providerPolicies).toEqual(["operator"]);
          expect(errors).toEqual([]);
          return;
        }
        if (scenario === "success") {
          await host.session.prompt("/opsx:flow plan");
          await host.session.waitForIdle();
          expect(dismissPicker).toBe(false);
          expect(calls).toBe(0);
          expect(starts).toEqual([]);
          expect(fs.existsSync(directory)).toBe(false);
          expect(JSON.stringify(manager.getBranch())).not.toContain(
            "pi-openspec-x/plan-create-start",
          );
        }
        if (blocked) {
          if (nativeGoal) {
            await host.session.prompt("/fixture-focus");
            const control = getGoalWorkflowControl(manager.getSessionId())!;
            seedBinding(control.getIdentity()!.goalId);
            if (scenario === "blocked-open") {
              await host.session.prompt("/goal-unfocus");
              expect(control.getIdentity()).toBeFalsy();
            }
          } else if (scenario !== "blocked-confirm") seedBinding();
          const before = snapshot();
          await host.session.prompt(
            scenario === "blocked-picker"
              ? "/opsx:flow plan --agent"
              : "/opsx:flow plan --agent new-change",
          );
          await userDelivery;
          await host.session.waitForIdle();
          if (scenario === "blocked-confirm" || scenario === "blocked-picker") {
            expect(results[0]?.error, JSON.stringify(results)).toBe(true);
          } else {
            expect(calls).toBe(0);
            expect(pickerNotifications.join(" ")).toMatch(
              scenario === "blocked-unreadable"
                ? /Cannot verify open Goal-X bindings/
                : scenario === "blocked-focused"
                  ? /implementation is bound or pending/
                  : /Focus the existing OpenSpec goal/,
            );
          }
          expect(snapshot()).toEqual(before);
          expect(fs.existsSync(directory)).toBe(false);
          expect(creationCommands).toEqual([]);
          return;
        }
        let prompt = agent ? "/opsx:flow plan --agent" : "/opsx:flow plan";
        if (explores) prompt = "/opsx:flow explore Path  with  spacing?";
        else if (scenario === "ordinary") prompt = "Ordinary discussion.";
        else if (scenario === "named-review" || scenario === "named-create")
          prompt = "/opsx:flow plan new-change";
        if (namedAgent) prompt += " new-change";
        if (note) prompt += ` -- ${note}`;
        await host.session.prompt(prompt);
        await userDelivery;
        await host.session.waitForIdle();
        if (note) {
          expect(firstInput).toContain(note);
          expect(starts.filter((start) => start.includes(note))).toHaveLength(
            1,
          );
          expect(JSON.stringify(manager.getBranch()).split(note)).toHaveLength(
            2,
          );
        }
        if (scenario === "no-isolation" || scenario === "create-foreign-bash") {
          expect(calls).toBe(0);
          expect(starts).toEqual([]);
          expect(fs.existsSync(directory)).toBe(false);
          return;
        }
        if (scenario === "research-retry") {
          expect(results[0]?.output).toContain("first");
          expect(results[1]?.error).toBe(true);
          expect(providerPolicies).toEqual(Array(5).fill("opsx-explore"));
          expectBlockedWorkflowTool(manager.getBranch(), OPSX_REVIEW_SPEC_TOOL);
          expect(fs.existsSync(path.join(cwd, "leaked"))).toBe(false);
          expect(sandbox?.getProfile()).toBe("operator");
          return;
        }
        if (scenario === "research-bash-lost") {
          expect(JSON.stringify(manager.getBranch())).toContain(
            "Sandbox-managed Bash",
          );
          expect(results).toHaveLength(1);
          expect(fs.existsSync(directory)).toBe(false);
          expect(sandbox?.getProfile()).toBeUndefined();
          return;
        }
        if (scenario === "research-bash-grant") {
          expect(results[1]?.output, JSON.stringify(results)).toContain(
            "granted",
          );
          expect(planning?.()).toBe("new-change");
          expect(await releasePlanning?.()).toBe(true);
          expect(sandbox?.getProfile()).toBeUndefined();
          expect(
            sandbox?.getPolicySnapshot().writeBoundary.allowWrite,
          ).toContain(grantTarget);
          return;
        }
        if (scenario === "research-reselected") {
          expect(planning?.()).toBe("new-change");
          expect(await releasePlanning?.()).toBe(true);
          expect(sandbox?.getProfile()).toBeUndefined();
          return;
        }
        async function verifyFailedAgentCleanup() {
          if (!agent) return;
          expect(planning?.()).toBeUndefined();
          requests[calls] = request;
          const previous = results.length;
          await host.session.prompt(
            "Ordinary discussion after failed agent creation.",
          );
          await host.session.waitForIdle();
          expect(results.slice(previous)).toMatchObject([
            {
              tool: CREATE_PLAN_CHANGE,
              error: true,
              output: expect.stringContaining("No unused explicit"),
            },
          ]);
          const id = "plain-follow-up";
          const target = path.join(changes, id);
          fs.mkdirSync(path.join(target, "specs"), { recursive: true });
          fs.writeFileSync(path.join(target, "requirements.md"), "普通规划");
          for (const [file, body] of Object.entries(artifacts))
            fs.writeFileSync(
              path.join(target, file),
              file === "design.md" ? "Plain design" : body,
            );
          requests[calls] = review;
          await host.session.prompt(`/opsx:flow plan ${id}`);
          await userDelivery;
          await host.session.waitForIdle();
          expect(planning?.()).toBe(id);
          const contracts = manager
            .getBranch()
            .filter(
              (row) =>
                row.type === "custom_message" &&
                row.customType === "pi-openspec-x/plan-mode-contract",
            );
          expect(contracts).toHaveLength(1);
          expect(JSON.stringify(contracts)).not.toContain("## 委托编排");
          expect(reviewRequests).toHaveLength(1);
          expect(reviewRequests[0].task).not.toContain("Required review item:");
          const record = projectRecords(cwd).readReview(
            id,
            readPlanRevision(cwd, id).revisionHash,
          );
          expect(record?.verdict).toBe("OKAY");
          expect(record?.scope).not.toBe("delegation");
        }
        if (scenario === "research-takeover" || scenario === "stale-handoff") {
          expect(JSON.stringify(manager.getBranch())).toContain(
            scenario === "research-takeover"
              ? "requires effective Sandbox"
              : "creation policy or request changed",
          );
          expect(fs.existsSync(directory)).toBe(false);
          expect(sandbox?.getProfile()).toBe("operator");
          await verifyFailedAgentCleanup();
          return;
        }
        if (scenario === "create-restore-refused") {
          expect(results.at(-1)?.error).toBe(true);
          expect(fs.existsSync(directory)).toBe(false);
          expect(planning?.()).toBeUndefined();
          return;
        }
        if (scenario === "parallel-research") {
          expect(JSON.stringify(manager.getBranch())).toContain(
            "parallel research",
          );
          expect(JSON.stringify(manager.getBranch())).toContain(
            "fixture blocked later",
          );
          expect(planning?.()).toBe("new-change");
          expect(creationCommands).toHaveLength(1);
          expect(await releasePlanning?.()).toBe(true);
          expect(sandbox?.getProfile()).toBe("operator");
          return;
        }
        if (research) {
          expect(results[0].output).toContain("未批准");
          expect(results[1].output).toContain("enabled");
          for (const name of [OPSX_REVIEW_SPEC_TOOL, "update_goal", "subagent"])
            expectBlockedWorkflowTool(manager.getBranch(), name);
          expect(providerPolicies.slice(0, 6)).toEqual(
            Array(6).fill("opsx-explore"),
          );
          expect(planning?.()).toBe("new-change");
          return;
        }
        if (scenario === "no-root") {
          expect(calls).toBe(0);
          expect(starts).toEqual([]);
          expect(fs.existsSync(changes)).toBe(false);
          expect(pickerNotifications).toContainEqual(
            expect.stringContaining("No OpenSpec root found"),
          );
          expect(JSON.stringify(manager.getBranch())).not.toContain(
            "OpenSpec flow command refused",
          );
          return;
        }
        if (scenario === "explore-switch-before-delivery") {
          expect(calls).toBe(0);
          await host.session.prompt("/fixture-switch");
          await host.session.waitForIdle();
          expect(calls).toBe(0);
          expect(fs.existsSync(path.join(cwd, "exploration-wrote"))).toBe(
            false,
          );
          expect(errors).toEqual([]);
          return;
        }
        if (scenario === "switched") {
          expect(calls).toBe(0);
          await host.session.prompt("/fixture-switch");
          await host.session.waitForIdle();
          expect(
            results.every(({ error }) => error),
            JSON.stringify(results),
          ).toBe(true);
          expect(fs.existsSync(directory)).toBe(false);
          expect(pickerNotifications).toContainEqual(
            expect.stringContaining("creation request expired. Retry"),
          );
          requests[calls] = request;
          await host.session.prompt("/opsx:flow plan");
          await host.session.waitForIdle();
          expect(planning?.()).toBe("new-change");
          expect(fs.existsSync(path.join(directory, ".openspec.yaml"))).toBe(
            true,
          );
          return;
        }
        if (scenario === "auth-retry" || scenario === "cancelled") {
          expect(fs.existsSync(directory)).toBe(false);
          if (scenario === "auth-retry")
            await runtime.setRuntimeApiKey("fixture-create", "local-only");
          await host.session.prompt(
            "Ordinary discussion after a failed start.",
          );
          await host.session.waitForIdle();
          expect(results.at(-1)).toMatchObject({
            tool: CREATE_PLAN_CHANGE,
            error: true,
            output: expect.stringContaining("No unused explicit"),
          });
          expect(fs.existsSync(directory)).toBe(false);
          requests[calls] = request;
          await host.session.prompt("/opsx:flow plan");
          await host.session.waitForIdle();
          expect(results.at(-1)).toMatchObject({
            tool: CREATE_PLAN_CHANGE,
            error: false,
          });
          expect(planning?.()).toBe("new-change");
          return;
        }
        expect(errors).toEqual([]);
        expect(starts).toHaveLength(1);
        if (scenario === "explore-restore-refused") {
          expect(sandbox!.getProfile()).toBe("opsx-explore");
          await host.session.extensionRunner.emit({
            type: "session_before_fork",
            entryId: "fixture",
            position: "at",
          });
          expect(notices).toEqual(
            expect.arrayContaining([
              expect.stringContaining(
                "You can select your preferred profile manually",
              ),
            ]),
          );
          expect((await sandbox!.setProfile(undefined)).ok).toBe(true);
          await host.session.prompt("/opsx:flow explore Explicit retry");
          await userDelivery;
          await host.session.waitForIdle();
          expect(starts).toEqual(["Path  with  spacing?", "Explicit retry"]);
          expect(sandbox!.getProfile()).toBe("opsx-explore");
          return;
        }
        if (explores)
          expect(sandbox?.getProfile()).toBe(
            scenario === "explore-profile-changed" ? undefined : "opsx-explore",
          );
        if (scenario === "explore-interrupted") {
          expect(calls).toBe(0);
          await host.session.prompt("Continue after Esc");
          expect(providerPolicies.at(-1)).toBe("opsx-explore");
          return;
        }
        if (scenario === "named-review" || scenario === "success") {
          const { revisionHash } = readPlanRevision(cwd, "new-change");
          expect(reviewRequests).toHaveLength(1);
          expect(reviewRequests[0].task).toContain(revisionHash);
          expect(reviewRequests[0].task.includes("Required review item:")).toBe(
            agent,
          );
          expect(
            projectRecords(cwd).readReview("new-change", revisionHash)
              ?.scope === "delegation",
          ).toBe(agent);
          expect(implementationAttempts).toBe(0);
          expect(delegated).toBe(0);
          expect(snapshot()).toEqual([]);
          if (scenario === "success") {
            const creation = results.find(
              ({ tool }) => tool === CREATE_PLAN_CHANGE,
            );
            expect(firstInput).toContain("never create the root");
            expect(firstInput).not.toMatch(
              /openspec new change|resolvedOutputPath/,
            );
            expect(creation?.output).toContain(
              "openspec instructions <artifact> --change new-change --json",
            );
            expect(creation?.output).toContain("after each artifact");
            expect(creation?.output.includes("## 委托编排")).toBe(agent);
          }
          expect(
            projectRecords(cwd).readReview("new-change", revisionHash)?.verdict,
          ).toBe("OKAY");
          for (const [file, body] of Object.entries(artifacts))
            expect(fs.readFileSync(path.join(directory, file), "utf8")).toBe(
              body,
            );
          if (scenario === "named-review") return;
          const runner = host.session.extensionRunner;
          const originalUI = runner.getUIContext();
          const before = calls;
          const branch = manager.getLeafId();
          const stderr = vi
            .spyOn(process.stderr, "write")
            .mockReturnValue(true);
          runner.setUIContext(undefined, "print");
          expect(runner.hasUI()).toBe(false);
          try {
            await host.session.prompt("/opsx:flow plan");
            await host.session.waitForIdle();
            expect(stderr).toHaveBeenLastCalledWith(
              "OpenSpec new-change: planning; independent review OKAY.\n",
            );
          } finally {
            runner.setUIContext(originalUI, "rpc");
            stderr.mockRestore();
          }
          expect(calls).toBe(before);
          expect(manager.getLeafId()).toBe(branch);
        }
        if (scenario === "activation-lost") {
          expect(results.at(-1)).toMatchObject({
            tool: CREATE_PLAN_CHANGE,
            error: true,
            output: expect.stringContaining(
              `Retry with /opsx:flow plan${agent ? " --agent" : ""} new-change`,
            ),
          });
          expect(fs.existsSync(path.join(directory, ".openspec.yaml"))).toBe(
            true,
          );
          if (agent) return await verifyFailedAgentCleanup();
          await host.session.prompt("/opsx:flow plan new-change");
          await userDelivery;
          await host.session.waitForIdle();
          expect(planning?.()).toBe("new-change");
          return;
        }
        const creations = results.filter(
          ({ tool }) => tool === CREATE_PLAN_CHANGE,
        );
        if (scenario === "named-create") {
          expect(creations[0].output).toContain(
            "Use the requested change ID: new-change",
          );
          expect(creations[1].error, JSON.stringify(results)).toBe(false);
          expect(planning?.()).toBe("new-change");
          expect(fs.existsSync(path.join(changes, "wrong-id"))).toBe(false);
          expect(
            fs.readFileSync(path.join(directory, "requirements.md"), "utf8"),
          ).toBe("已确认需求");
          return;
        }
        if (scenario === "refuse-body") {
          expect(creations[0].output).toContain("已取消");
          await verifyFailedAgentCleanup();
          expect(fs.existsSync(directory)).toBe(false);
          return;
        }
        if (scenario === "refuse-schema")
          expect(creations[0].output).toContain("已取消创建");
        if (scenario === "fallback") {
          expect(
            fs.readFileSync(path.join(directory, ".openspec.yaml"), "utf8"),
          ).toContain("schema: spec-driven");
          expect(
            fs.readFileSync(path.join(directory, "requirements.md"), "utf8"),
          ).toBe("已确认需求");
          return;
        }
        if (scenario === "success" || scenario === "duplicate") {
          expect(creations[0]).toMatchObject({
            error: false,
            output: expect.stringContaining(
              "Created and bound OpenSpec change new-change",
            ),
          });
          expect(planning?.()).toBe("new-change");
          expect(fs.readdirSync(changes).sort()).toEqual([
            "archive",
            "new-change",
          ]);
          if (scenario === "success") {
            expect(
              fs.readFileSync(path.join(directory, "proposal.md"), "utf8"),
            ).toBe("# Same run\n");

            expect(
              fs.readFileSync(path.join(directory, "requirements.md"), "utf8"),
            ).toBe("已确认需求");
            const binary = resolveOpenspecBinary();
            const version = await probeOpenspecVersion({ cwd });
            expect(version).toBe("2.2.0");
            const quote = (value: string) =>
              `'${value.replaceAll("'", "'\\''")}'`;
            expect(creationCommands).toEqual([
              `cd ${quote(cwd)} && ${quote(binary!)} new change 'new-change' --schema opsx-spec-driven --json`,
            ]);
            console.log(
              `OpenSpec ${version} (${binary}): successful Sandbox new change ${directory}`,
            );

            // Pi processes the real resources_discover handler at bind time;
            // assert the loader's actual registry rather than cache files alone.
            const skills = host.session.resourceLoader.getSkills().skills;
            expect(skills.map(({ name }) => name).sort()).toEqual([
              "openspec-apply-change",
              "openspec-archive-change",
              "openspec-explore",
              "openspec-propose",
              "openspec-sync-specs",
            ]);
            for (const { filePath } of skills) {
              expect(
                filePath.startsWith(
                  `${path.join(agentDir, "cache", "pi-openspec-x", "skills", version)}${path.sep}`,
                ),
              ).toBe(true);
              expect(fs.readFileSync(filePath, "utf8")).toContain(
                `generatedBy: "${version}"`,
              );
            }
            console.log(
              `Pi registered ${skills.length} OPSX skills generated by OpenSpec ${version}`,
            );
            await expect(
              runOpenspecJson(["list", "--json"], { cwd }),
            ).resolves.toMatchObject({
              root: { path: cwd },
              changes: [{ name: "new-change" }],
            });
            await expect(
              runOpenspecJson(["status", "--change", "new-change", "--json"], {
                cwd,
              }),
            ).resolves.toMatchObject({
              artifacts: expect.arrayContaining([
                {
                  id: "proposal",
                  outputPath: "proposal.md",
                  status: "done",
                  requires: ["requirements"],
                },
              ]),
            });
            await expect(
              getOpenspecArtifactInstructions("proposal", "new-change", {
                cwd,
              }),
            ).resolves.toMatchObject({
              artifactId: "proposal",
              changeName: "new-change",
              template: expect.any(String),
              resolvedOutputPath: path.join(directory, "proposal.md"),
            });
          } else
            expect(creations[1]).toMatchObject({
              error: true,
              output: expect.stringContaining("No unused explicit"),
            });
        } else {
          expect(
            creations.every(({ error }) => error),
            JSON.stringify(results),
          ).toBe(true);
          if (!explores) expect(creations).toHaveLength(1);
          expect(planning?.()).toBeUndefined();
          if (scenario === "collision")
            expect(fs.readdirSync(directory)).toEqual(["sentinel"]);
          else expect(fs.existsSync(directory)).toBe(false);
          if (scenario === "collision") await verifyFailedAgentCleanup();
        }
        if (explores) {
          expect(calls, JSON.stringify(manager.getBranch())).toBeGreaterThan(0);
          expect(starts).toEqual(["Path  with  spacing?"]);
          if (scenario === "explore") {
            const sessions = await sdk.SessionManager.list(
              cwd,
              path.join(cwd, "sessions"),
            );
            expect(sessions).toMatchObject([
              { firstMessage: "Path  with  spacing?" },
            ]);
            expect(manager.getBranch()).toContainEqual(
              expect.objectContaining({
                type: "custom_message",
                customType: "fixture-first-prompt-memory",
                content: "Memory for: Path  with  spacing?",
              }),
            );
          }
          expect(providerPolicies[0]).toBe("opsx-explore");
          expect(results[0]).toMatchObject({ tool: "bash", error: false });
          const transcript = JSON.stringify(manager.getBranch());
          expect(transcript).toContain(
            "OpenSpec exploration does not authorize workflow operations.",
          );
          expect(fs.existsSync(path.join(cwd, "exploration-wrote"))).toBe(
            allowedWrite,
          );
          expect(reviewRequests).toEqual([]);
          expectBlockedWorkflowTool(manager.getBranch(), OPSX_REVIEW_SPEC_TOOL);
          if (scenario === "explore") {
            const before = calls;
            await host.session.prompt("Ordinary discussion.");
            expect(calls).toBeGreaterThan(before);
          }
          if (scenario === "explore-profile-changed")
            expect(transcript).toContain("requires effective Sandbox");
        }
      } finally {
        await host.session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
        host.session.dispose();
        await runtime.settleCredentialWrites();
      }
    } finally {
      vi.unstubAllEnvs();
      if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);
