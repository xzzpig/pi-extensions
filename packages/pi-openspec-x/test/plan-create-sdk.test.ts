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
import { getSandboxService } from "../../pi-sandbox/src/service.ts";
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
  "explore-prefix",
  "explore",
  "explore-input-handled",
  "explore-auth-failed",
  "explore-temp-default",
  "explore-named-override",
  "explore-profile-changed",
  "explore-profile-reapplied",
  "explore-existing-planner",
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
    const focusedExplore = [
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
      scenario === "named-review" ||
      scenario === "explore-existing-planner"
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
          if (checkPrefix) snapshots.push(structuredClone(context.messages));
          if (!calls) firstInput = JSON.stringify(context.messages);
          if (
            ["explore", "explore-active", "explore-paused"].includes(scenario)
          ) {
            const instructions = context.messages.filter((message) =>
              JSON.stringify(message.content).includes(
                "Ground in the CLI first",
              ),
            );
            expect(instructions).toHaveLength(1);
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
          if (explores || research || scenario === "research-retry")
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
                  pi.registerCommand("fixture-focus", {
                    description: "Create a non-autonomous native goal",
                    async handler(_args, ctx) {
                      core.lifecycle.create(
                        {
                          objective: "Fixture goal",
                          autoContinue: false,
                          sisyphus: false,
                        },
                        ctx,
                        false,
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
            if (explores || scenario === "activation-lost") {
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
            const explore = registerFlowExplore(pi);
            registerFlowCommand(pi, {
              explore: explore.start,
              exploring: explore.isInProgress,
              planNew: registerPlanCreate(
                pi,
                planner,
                registerImplementationEntry(pi, planner).assertAgentCreation,
              ),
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
              if (scenario === "explore-interrupted") ctx.abort();
              if (cancel) {
                cancel = false;
                ctx.abort();
              }
            });
            pi.on("tool_result", async (event, ctx) => {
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
                  if (scenario === "blocked-confirm") seedBinding();
                  if (research && calls === 1) return "提供反馈";
                  return scenario === "refuse-body" ? "取消" : "确认写入";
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
            expect(sandbox!.getProfile()).toBe("operator");
          };
          const topic = "Compare  alternatives";
          requests[calls] = {
            name: "bash",
            arguments: { command: "echo prefix-probe" },
          };
          await explore(topic);
          await session.prompt("Ordinary follow-up");
          await explore("Another exploration");
          expect(providerPolicies.slice(2)).toEqual([
            "operator",
            "opsx-explore",
            "opsx-explore",
            "operator",
            "opsx-explore",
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
            expect(methods).toHaveLength(i === 1 || i === 4 ? 1 : 0);
          }
          const branch = manager.getBranch();
          const notes = branch.filter(
            (row) =>
              row.type === "custom_message" &&
              row.customType === "pi-openspec-x/explore-instructions",
          );
          expect(notes).toHaveLength(2);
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
          expect(implementationAttempts).toBe(0);
          expect(JSON.stringify(manager.getBranch())).toContain(
            "Finish OpenSpec exploration before starting or changing a flow.",
          );
          expect(reviewRequests).toEqual([]);
          expect(snapshot()).toEqual(originalGoals);
          expect(fs.readdirSync(changes)).toEqual([]);
          expect(
            fs.readFileSync(path.join(agentDir, "sandbox.json"), "utf8"),
          ).toBe(originalConfig);
          expect(sandbox!.getProfile()).toBe("operator");
          expect(errors).toEqual([]);
          return;
        }
        if (scenario === "explore-existing-planner") {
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
          expect(sandbox!.getProfile()).toBe("opsx-planner");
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
          expect(sandbox?.getProfile()).toBe(sandbox ? "operator" : undefined);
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
          expect(sandbox!.getProfile()).toBeUndefined();
          return;
        }
        if (explores)
          expect(sandbox?.getProfile()).toBe(
            scenario === "explore-profile-changed" ? undefined : "operator",
          );
        if (scenario === "explore-interrupted") {
          expect(calls).toBe(0);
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
