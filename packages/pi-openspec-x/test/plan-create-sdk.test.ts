import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { createGoalCore } from "../../pi-goal-x/extensions/goal-state.ts";
import { registerGoalCommands } from "../../pi-goal-x/extensions/goal-commands.ts";
import { registerGoalEvents } from "../../pi-goal-x/extensions/goal-events.ts";
import { getGoalWorkflowControl } from "../../pi-goal-x/extensions/goal-workflow-control.ts";
import { registerFlowCommand } from "../src/flow-command.ts";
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

test.each([
  "explore",
  "explore-active",
  "explore-paused",
  "explore-keep",
  "explore-dismiss",
  "explore-headless",
  "explore-changed-focus",
  "ordinary",
  "success",
  "duplicate",
  "collision",
  "no-root",
  "no-isolation",
  "deny-write",
  "activation-lost",
  "named-review",
  "cancelled",
  "auth-retry",
  "switched",
])(
  "fixed host creates only within its explicit startup: %s",
  { timeout: 35_000 },
  async (scenario) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-create-host-"));
    const agentDir = path.join(cwd, "agent");
    const focusedExplore = scenario.startsWith("explore-");
    const explores = focusedExplore || scenario === "explore";
    const goalToolsPath = path.resolve(
      import.meta.dirname,
      "../../pi-goal-x/extensions/goal-tools.ts",
    );
    const registerGoalTools = focusedExplore
      ? (await import(/* @vite-ignore */ goalToolsPath)).registerGoalTools
      : undefined;
    const goalDirectory = path.join(cwd, ".pi", "goals");
    const snapshot = () =>
      fs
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
      "design.md": "Design fixture\n",
      "tasks.md": "- [ ] 1.1 Task fixture\n",
      "specs/fixture.md": "Specification fixture\n",
    };
    if (scenario === "named-review") {
      fs.mkdirSync(path.join(directory, "specs"), { recursive: true });
      for (const [file, body] of Object.entries(artifacts))
        fs.writeFileSync(path.join(directory, file), body);
    }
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
          disabled: scenario === "no-isolation",
        },
        profiles: {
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
      const manager = sdk.SessionManager.create(
        cwd,
        path.join(cwd, "sessions"),
      );
      const request = {
        name: CREATE_PLAN_CHANGE,
        arguments: { changeId: "new-change" },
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
      if (scenario === "duplicate") requests.push(request);
      else if (explores)
        requests.unshift({
          name: "bash",
          arguments: { command: "touch exploration-wrote" },
        });
      else if (scenario === "success") requests.push(...writes, review);
      else if (scenario === "named-review") requests[0] = review;
      const reviewRequests: SubagentDelegationRequest[] = [];
      runtime.registerProvider("fixture-create", {
        api: "fixture-create",
        ...(scenario === "auth-retry" ? {} : { apiKey: "local-only" }),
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
        streamSimple(model) {
          const tool = requests[calls++];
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
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: stopReason, message });
          stream.end(message);
          return stream;
        },
      });
      let beforeExplore: ReturnType<typeof snapshot> | undefined;
      const errors: string[] = [];
      const starts: string[] = [];
      const results: Array<{ tool: string; error: boolean; output: string }> =
        [];
      let planning: (() => string | undefined) | undefined;
      let replay:
        | Parameters<
            import("@earendil-works/pi-coding-agent").ExtensionAPI["sendMessage"]
          >[0]
        | undefined;
      const loaderOptions = {
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths: [sandboxEntry],
        extensionFactories: [
          ...(focusedExplore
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
                      core.replaceGoal(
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
            if (scenario === "switched") {
              const send = pi.sendMessage.bind(pi);
              pi.sendMessage = (message, options) => {
                if (
                  !replay &&
                  message.customType === "pi-openspec-x/plan-create-start"
                )
                  replay = message;
                else send(message, options);
              };
              pi.registerCommand("fixture-switch", {
                description:
                  "Replace the session before delivering the old launch input.",
                async handler(_args, ctx) {
                  const oldId = ctx.sessionManager.getSessionId();
                  const result = await ctx.newSession({
                    withSession: async (next) => {
                      expect(next.sessionManager.getSessionId()).not.toBe(
                        oldId,
                      );
                      expect(replay).toBeDefined();
                      await next.sendMessage(replay!, { triggerTurn: true });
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
            registerFlowCommand(pi, {
              explore: registerFlowExplore(pi),
              planNew: registerPlanCreate(pi, planner),
              plan: (id, ctx, agentPlanning) =>
                planner.start(id, ctx, undefined, agentPlanning),
              implement: () => {
                throw new Error("Unexpected implementation start");
              },
            });
            pi.on("before_agent_start", (event, ctx) => {
              starts.push(
                "message" in event
                  ? String(event.message.content)
                  : event.prompt,
              );
              planning = () => planner.planning(ctx)?.changeId;
              if (cancel) {
                cancel = false;
                ctx.abort();
              }
            });
            pi.on("tool_result", async (event, ctx) => {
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
              retry: { enabled: false },
              compaction: { enabled: false },
            }),
          });
          const result = await sdk.createAgentSessionFromServices({
            services,
            model: runtime.getModel("fixture-create", "local"),
            sessionManager: target.sessionManager,
            sessionStartEvent: target.sessionStartEvent,
            tools: [
              "bash",
              "write",
              CREATE_PLAN_CHANGE,
              OPSX_REVIEW_SPEC_TOOL,
              ...(focusedExplore && scenario !== "explore-active"
                ? ["update_goal"]
                : []),
            ],
          });
          return { ...result, services, diagnostics: services.diagnostics };
        },
        { cwd, agentDir, sessionManager: manager },
      );
      const bind = (session: typeof host.session) =>
        session.bindExtensions({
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
      host.setRebindSession(bind);
      try {
        await bind(host.session);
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
              "OpenSpec explore is read-only.",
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
        let prompt = "/opsx:flow plan";
        if (scenario === "explore")
          prompt = "/opsx:flow explore Path  with  spacing?";
        else if (scenario === "ordinary") prompt = "Ordinary discussion.";
        else if (scenario === "named-review")
          prompt = "/opsx:flow plan new-change";
        await host.session.prompt(prompt);
        await host.session.waitForIdle();
        if (scenario === "switched") {
          expect(calls).toBe(0);
          await host.session.prompt("/fixture-switch");
          await host.session.waitForIdle();
          expect(
            results.every(({ error }) => error),
            JSON.stringify(results),
          ).toBe(true);
          expect(fs.existsSync(directory)).toBe(false);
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
        if (scenario === "named-review" || scenario === "success") {
          const { revisionHash } = readPlanRevision(cwd, "new-change");
          expect(reviewRequests).toHaveLength(1);
          expect(reviewRequests[0].task).toContain(revisionHash);
          expect(
            projectRecords(cwd).readReview("new-change", revisionHash)?.verdict,
          ).toBe("OKAY");
          for (const [file, body] of Object.entries(artifacts))
            expect(fs.readFileSync(path.join(directory, file), "utf8")).toBe(
              body,
            );
          if (scenario === "named-review") return;
        }
        if (scenario === "activation-lost") {
          expect(results.at(-1)).toMatchObject({
            tool: CREATE_PLAN_CHANGE,
            error: true,
            output: expect.stringContaining(
              "Retry with /opsx:flow plan new-change",
            ),
          });
          expect(fs.existsSync(path.join(directory, ".openspec.yaml"))).toBe(
            true,
          );
          await host.session.prompt("/opsx:flow plan new-change");
          await host.session.waitForIdle();
          expect(planning?.()).toBe("new-change");
          return;
        }
        const creations = results.filter(
          ({ tool }) => tool === CREATE_PLAN_CHANGE,
        );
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
          if (scenario === "success")
            expect(
              fs.readFileSync(path.join(directory, "proposal.md"), "utf8"),
            ).toBe("# Same run\n");
          else
            expect(creations[1]).toMatchObject({
              error: true,
              output: expect.stringContaining("No unused explicit"),
            });
        } else {
          expect(
            creations.every(({ error }) => error),
            JSON.stringify(results),
          ).toBe(true);
          if (scenario !== "explore") expect(creations).toHaveLength(1);
          expect(planning?.()).toBeUndefined();
          if (scenario === "collision")
            expect(fs.readdirSync(directory)).toEqual(["sentinel"]);
          else expect(fs.existsSync(directory)).toBe(false);
        }
        if (scenario === "explore") {
          expect(calls, JSON.stringify(manager.getBranch())).toBeGreaterThan(0);
          expect(starts).toEqual(["Path  with  spacing?"]);
          expect(JSON.stringify(manager.getBranch())).toContain(
            "OpenSpec explore is read-only.",
          );
          expect(fs.existsSync(path.join(cwd, "exploration-wrote"))).toBe(
            false,
          );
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
      if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);
