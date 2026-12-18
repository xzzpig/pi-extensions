/** Actual Pi/Goal-X SDK recovery and cancellation through the current OPSX entries. */
import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { test, expect, vi } from "vitest";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { registerProjectFlowCancel } from "../src/project-flow-cancel.ts";
import { registerImplementationEntry } from "../src/implementation-entry.ts";
import { registerPlanEntry } from "../src/plan-entry.ts";
import { registerFlowCommand as registerCurrentFlowCommand } from "../src/flow-command.ts";
import {
  loadGoalWorkflowPeerFacet,
  readGoalWorkflowService,
  probeGoalXDependency,
} from "../src/dependencies.ts";
import { readPlanRevision } from "../src/plan-revision.ts";
import { projectRecords } from "../src/project-records.ts";
import { createGoalCore } from "../../pi-goal-x/extensions/goal-state.ts";
import { registerGoalCommands } from "../../pi-goal-x/extensions/goal-commands.ts";
import { registerGoalEvents } from "../../pi-goal-x/extensions/goal-events.ts";
import {
  captureChangeBaseline,
  writeChangeBaselineIfAbsent,
} from "../../pi-goal-x/extensions/goal-change-baseline.ts";
import { readActiveGoalPoolView } from "../../pi-goal-x/extensions/storage/goal-files.ts";

function readActiveGoalFiles(
  ctx: Parameters<typeof readActiveGoalPoolView>[0],
) {
  return [...readActiveGoalPoolView(ctx).values()];
}

test.each([
  "native",
  "opsx",
  "policy-changed",
  "policy-reapplied",
  "policy-reapplied-switch",
  "role-only-clear",
  "role-only-switch",
  "foreign-native-clear",
  "foreign-opsx-cancel",
  "policy-unavailable",
  "native-rollback-pending",
  "rollback",
  "rollback-pending",
  "rollback-abandon",
  "rollback-retry",
  "rollback-new-work",
  "rollback-stop-error",
])(
  "%s recovery prepares policy before taking over the same Goal-X goal in another SDK session",
  async (route) => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "opsx-native-goal-handoff-"),
    );
    const agentDir = path.join(root, "agent"),
      goalsRoot = path.join(root, "goals");
    fs.mkdirSync(agentDir);
    fs.mkdirSync(path.join(root, ".pi"));
    fs.writeFileSync(
      path.join(root, ".pi", "pi-goal-x-settings.json"),
      JSON.stringify({
        goalsRoot,
        autoSelectSingleGoal: false,
        maxAutonomousRuns: 2,
      }),
    );
    const change = path.join(root, "openspec/changes/change-a");
    fs.mkdirSync(path.join(change, "specs"), { recursive: true });
    for (const name of [
      "proposal.md",
      "requirements.md",
      "design.md",
      "tasks.md",
      "specs/fixture.md",
    ])
      fs.writeFileSync(path.join(change, name), "fixture\n");
    fs.appendFileSync(
      path.join(change, "design.md"),
      "\n## 委托编排\nUse a single serial worker.\n",
    );
    const { revisionHash } = readPlanRevision(root, "change-a");
    projectRecords(root).writeReview({
      changeId: "change-a",
      revisionHash,
      verdict: "OKAY",
      scope: "delegation",
      source: {
        requestId: "review",
        ownerRunId: "plan",
        nodeId: "node",
        runId: "native-review",
      },
    });
    const rollingBack = route.includes("rollback");
    const willRollback = route === "rollback" || route === "rollback-retry";
    const keepsGoal = [
      "policy-unavailable",
      "native-rollback-pending",
      "rollback-pending",
      "rollback-new-work",
      "rollback-stop-error",
    ].includes(route);
    let terminalChecks = 0;
    const business = path.join(root, "unchanged.txt");
    if (rollingBack) {
      fs.writeFileSync(business, "baseline\n");
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: root, stdio: "pipe" });
      git("init", "-q");
      fs.writeFileSync(
        path.join(root, ".git/info/exclude"),
        "/agent/\n/goals/\n/sessions/\n",
      );
      git("add", "unchanged.txt");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "baseline",
      );
    }
    let isolation = false;
    const errors: string[] = [];
    const stopRequests: string[] = [];
    const closers: Array<() => Promise<void>> = [];
    try {
      async function start(withOpsx = false) {
        let profile = "operator";
        let generation = 0;
        let policyReadable = true;
        const observedBeforeProfile: string[] = [];
        const runtime = await ModelRuntime.create({
          authPath: path.join(agentDir, "auth.json"),
          modelsPath: null,
          modelsStorePath: path.join(agentDir, "models.json"),
          refreshOnCreate: false,
          allowModelNetwork: false,
        });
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
              const core = createGoalCore(pi);
              registerGoalCommands(core);
              registerGoalEvents(core);
              // This is a real synchronous checkpoint listener, not a pre-resume hook.
              pi.events.on("pi-goal:before-auto-continue:v1", (data) => {
                if (
                  !data ||
                  typeof data !== "object" ||
                  !("defer" in data) ||
                  typeof data.defer !== "function"
                )
                  return;
                data.defer({
                  owner: "sdk-fixture",
                  reason: "Do not start a provider turn.",
                });
              });
              pi.registerCommand("fixture-unfocus", {
                description: "Leave the native target open without focusing it",
                async handler(_args, ctx) {
                  core.focus.setFocus(null, ctx, "cleared");
                },
              });
              pi.registerCommand("fixture-seed", {
                description: "Native fixture creation",
                handler: async (_args, ctx) => {
                  core.lifecycle.create(
                    {
                      objective: "Native goal handoff fixture",
                      autoContinue: false,
                      sisyphus: false,
                    },
                    ctx,
                    false,
                  );
                  if (rollingBack) {
                    const baseline = await captureChangeBaseline(
                      ctx,
                      core.state.goal!.id,
                      { depth: 0, reason: "turn_start" },
                    );
                    expect(baseline).toBeDefined();
                    expect(writeChangeBaselineIfAbsent(ctx, baseline!)).toBe(
                      true,
                    );
                  }
                },
              });
            },
            ...(withOpsx
              ? [
                  async (pi: Parameters<typeof registerPlanEntry>[0]) => {
                    await probeGoalXDependency();
                    const entry = registerPlanEntry(pi, {
                      service: async (sessionId) => ({
                        getProfile: () => profile,
                        listProfiles: () => ["operator", "opsx-agent"],
                        async setProfile(name) {
                          if (name === "opsx-agent") {
                            await new Promise<void>((resolve) =>
                              setImmediate(resolve),
                            );
                            observedBeforeProfile.push(
                              readActiveGoalFiles({
                                cwd: root,
                                goalStorageRoot: goalsRoot,
                              })[0]?.status ?? "missing",
                            );
                          }
                          profile = name ?? "operator";
                          generation++;
                          return { ok: true };
                        },
                        getPolicySnapshot: () => {
                          if (!policyReadable)
                            throw new Error("Fixture policy unavailable.");
                          return {
                            version: 1,
                            sessionId,
                            generation,
                            selectedProfile: profile,
                            initialized: true,
                            filesystemEnforced:
                              profile === "operator" || isolation,
                            writeBoundary: {
                              allowWrite: ["openspec/**"],
                              denyWrite: [
                                path.join(
                                  root,
                                  "openspec/changes/change-a/requirements.md",
                                ),
                              ],
                            },
                          };
                        },
                      }),
                    });
                    const implementation = registerImplementationEntry(
                      pi,
                      entry,
                    );
                    registerCurrentFlowCommand(pi, {
                      plan() {},
                      implement: implementation.start,
                      resume: implementation.resume,
                      cancel: registerProjectFlowCancel(
                        pi,
                        implementation.prepareClear,
                      ),
                    });
                    let sessionId = "";
                    pi.registerCommand("fixture-starts", {
                      description: "Provide test-native launch events",
                      async handler(_args, ctx) {
                        sessionId = ctx.sessionManager.getSessionId();
                        const ids = rollingBack
                          ? ["owned-a", "foreign"]
                          : ["owned-a", "owned-b", "foreign"];
                        for (const id of ids)
                          pi.events.emit("subagent:async-started", {
                            lifecycleArtifactVersion: 3,
                            id,
                            sessionId:
                              id === "foreign" ? "old-session" : sessionId,
                          });
                      },
                    });
                    pi.events.on("subagents:rpc:v1:request", (raw) => {
                      const { requestId, method, params } = raw as {
                        requestId: string;
                        method: string;
                        params: { id?: string };
                      };
                      const reply = (data: object, success = true) =>
                        pi.events.emit(`subagents:rpc:v1:reply:${requestId}`, {
                          version: 1,
                          requestId,
                          method,
                          success,
                          ...data,
                        });
                      if (method === "ping")
                        return reply({
                          data: {
                            session: { sessionId },
                            capabilities: { stop: true },
                          },
                        });
                      if (method === "status") {
                        if (rollingBack && params.id) {
                          expect(params.id).toBe("owned-a");
                          terminalChecks++;
                          if (route === "rollback-new-work")
                            pi.events.emit("subagent:async-started", {
                              lifecycleArtifactVersion: 3,
                              id: "late-current-run",
                              sessionId,
                            });
                          return reply({
                            data: {
                              details: {
                                runId: params.id,
                                lifecycleStatus: {
                                  processTerminal: {
                                    version: 1,
                                    runId: params.id,
                                    state:
                                      route === "rollback" ||
                                      (route === "rollback-retry" &&
                                        terminalChecks > 1)
                                        ? "observed"
                                        : "pending",
                                  },
                                },
                              },
                            },
                          });
                        }
                        const stopped = rollingBack && stopRequests.length > 0;
                        const ids = rollingBack
                          ? ["owned-a"]
                          : ["owned-a", "owned-b", "foreign"];
                        return reply({
                          data: {
                            fleet: {
                              version: 1,
                              totalActive: stopped ? 0 : ids.length,
                            },
                            asyncSnapshot: {
                              kind: "pi-subagents.async-status-snapshot",
                              version: 1,
                              omitted: {
                                runs: 0,
                                children: 0,
                                byteLimitExceeded: false,
                              },
                              runs: ids.map((id) => ({
                                id,
                                state: stopped ? "stopped" : "running",
                              })),
                            },
                          },
                        });
                      }
                      if (method === "stop" && params.id) {
                        stopRequests.push(params.id);
                        if (
                          (!rollingBack || route === "rollback-stop-error") &&
                          stopRequests.length === 1
                        )
                          return reply(
                            {
                              error: {
                                message: "Fixture first request failed.",
                              },
                            },
                            false,
                          );
                        return reply({
                          data: { runId: params.id, state: "stopping" },
                        });
                      }
                    });
                  },
                ]
              : []),
          ],
        });
        await loader.reload();
        const manager = SessionManager.create(
          root,
          path.join(root, "sessions"),
        );
        const { session } = await createAgentSession({
          cwd: root,
          agentDir,
          modelRuntime: runtime,
          sessionManager: manager,
          resourceLoader: loader,
          tools: [],
          settingsManager: SettingsManager.inMemory({}),
        });
        closers.push(async () => {
          await session.extensionRunner.emit({
            type: "session_shutdown",
            reason: "quit",
          });
          session.dispose();
          await runtime.settleCredentialWrites();
        });
        await session.bindExtensions({
          mode: "print",
          onError: (event) => errors.push(event.error),
        });
        return {
          manager,
          session,
          profile: () => profile,
          generation: () => generation,
          changePolicy(name = "new-operator") {
            profile = name;
            generation++;
          },
          setPolicyReadable(value: boolean) {
            policyReadable = value;
          },
          observedBeforeProfile,
        };
      }

      const a = await start();
      await a.session.prompt("/fixture-seed");
      await a.session.prompt("/goal-pause");
      const storage = { cwd: root, goalStorageRoot: goalsRoot };
      const [paused] = readActiveGoalFiles(storage);
      expect(paused).toMatchObject({
        status: "paused",
        scheduler: { owner: a.manager.getSessionId() },
      });
      let restoredProfile = "operator";
      if (route === "policy-reapplied") restoredProfile = "opsx-agent";
      if (route === "policy-changed") restoredProfile = "new-operator";
      if (!paused) throw new Error("Native fixture goal missing.");
      const binding = {
        goalId: paused.id,
        changeId: "change-a",
        mode: "agent",
        revisionHash,
      } as const;
      projectRecords(root).bindGoal(binding);

      const b = await start(true);
      expect(b.manager.getSessionId()).not.toBe(a.manager.getSessionId());
      await b.session.prompt("/goal-focus");
      expect(
        readGoalWorkflowService(
          await loadGoalWorkflowPeerFacet(),
          b.manager.getSessionId(),
        ).getIdentity(),
      ).toMatchObject({ goalId: paused.id, status: "paused" });
      expect(projectRecords(root).readBinding(paused.id)).toEqual(binding);
      expect(readActiveGoalFiles(storage)).toEqual([paused]);
      let confirmations = 0;
      b.session.extensionRunner.setUIContext(
        {
          ...b.session.extensionRunner.getUIContext(),
          async confirm(title) {
            expect(title).toBe("Resume paused goal?");
            confirmations++;
            return true;
          },
        },
        "tui",
      );
      await b.session.extensionRunner.emit({
        type: "session_start",
        reason: "resume",
      });
      expect(confirmations).toBe(1);
      expect(readActiveGoalFiles(storage)).toMatchObject([
        {
          id: paused.id,
          status: "paused",
          scheduler: { owner: a.manager.getSessionId() },
        },
      ]);
      expect(b.profile()).toBe("operator");
      if (route === "native") {
        const runner = b.session.extensionRunner;
        const normalUI = runner.getUIContext();
        const notify = vi.fn();
        const select = vi.fn();
        runner.setUIContext(
          { ...normalUI, notify, select, confirm: async () => true },
          "tui",
        );
        const original = fs.openSync;
        const directory = path.join(fs.realpathSync(root), ".pi");
        const opening = vi
          .spyOn(mutableFs, "openSync")
          .mockImplementation((file, flags, mode) => {
            if (
              typeof file === "string" &&
              file.endsWith("/opsx") &&
              fs.realpathSync(path.dirname(file)) === directory
            )
              throw Object.assign(new Error("EACCES: permission denied"), {
                code: "EACCES",
              });
            return original(file, flags, mode);
          });
        syncBuiltinESMExports();
        try {
          const active = readActiveGoalFiles(storage);
          const diagnostic = expect.stringMatching(
            /Cannot read OpenSpec bindings at .*\.pi\/opsx\/bindings: EACCES.*Fix the project storage and retry/,
          );
          await b.session.prompt("/goal-resume");
          expect(notify).toHaveBeenCalledWith(diagnostic, "warning");
          expect(readActiveGoalFiles(storage)).toEqual(active);
          for (const confirmed of [false, true]) {
            notify.mockClear();
            const confirm = vi.fn(async () => {
              expect(notify).toHaveBeenCalledWith(diagnostic, "error");
              return confirmed;
            });
            runner.setUIContext(
              { ...normalUI, notify, select, confirm },
              "tui",
            );
            await b.session.prompt("/goal-clear");
            expect(confirm).toHaveBeenCalledOnce();
            expect(readActiveGoalFiles(storage)).toEqual(active);
            expect(b.profile()).toBe("operator");
            expect(stopRequests).toEqual([]);
            expect(select).not.toHaveBeenCalled();
          }
          for (const command of ["/goal-resume", "/goal-clear"]) {
            await b.session.prompt("/fixture-unfocus");
            const prefix = b.manager.getBranch().length;
            notify.mockClear();
            runner.setUIContext(
              { ...normalUI, notify, select, confirm: async () => true },
              "tui",
            );
            await b.session.prompt(command);
            const newEntries = b.manager.getBranch().slice(prefix);
            expect(newEntries).toContainEqual(
              expect.objectContaining({
                type: "custom",
                customType: "pi-goal-focus",
                data: expect.objectContaining({
                  focusedGoalId: paused.id,
                  reason: "selected",
                }),
              }),
            );
            expect(notify).toHaveBeenCalledWith(
              diagnostic,
              command === "/goal-resume" ? "warning" : "error",
            );
            expect(readActiveGoalFiles(storage)).toEqual(active);
            expect(b.profile()).toBe("operator");
            expect(stopRequests).toEqual([]);
            expect(select).not.toHaveBeenCalled();
          }
        } finally {
          opening.mockRestore();
          syncBuiltinESMExports();
          runner.setUIContext(normalUI, "tui");
        }
      }
      isolation = true;
      if (route === "native")
        await b.session.extensionRunner.emit({
          type: "session_start",
          reason: "resume",
        });
      else await b.session.prompt("/opsx:flow resume change-a");
      expect(confirmations).toBe(route === "native" ? 2 : 1);
      expect(b.profile()).toBe("opsx-agent");
      expect(b.observedBeforeProfile).toEqual(["paused", "paused"]);
      await b.session.prompt("/goal-pause");
      expect(b.profile()).toBe("opsx-agent");
      await b.session.prompt("/opsx:flow resume change-a");
      expect(confirmations).toBe(route === "native" ? 2 : 1);
      expect(b.observedBeforeProfile).toEqual(["paused", "paused"]);
      expect(readActiveGoalFiles(storage)).toMatchObject([
        {
          id: paused?.id,
          status: "active",
          scheduler: { owner: b.manager.getSessionId() },
        },
      ]);
      fs.writeFileSync(business, "keep this file\n");
      await b.session.prompt("/fixture-starts");
      const ui = b.session.extensionRunner.getUIContext();
      const rollbackWarnings: string[] = [];
      b.session.extensionRunner.setUIContext(
        {
          ...ui,
          async confirm(title) {
            if (
              rollingBack &&
              title === "Stop current-session runs for rollback?"
            )
              return true;
            expect(title).toBe("Clear goal?");
            return true;
          },
          async select(title, options) {
            if (title === "What should happen to the goal's workspace changes?")
              return options[rollingBack ? 1 : 0];
            if (rollingBack) {
              rollbackWarnings.push(title);
              let expectedWarning = "has not confirmed that run owned-a exited";
              if (route === "rollback-new-work")
                expectedWarning = "New Subagents work appeared";
              if (route === "rollback-stop-error")
                expectedWarning = "Fixture first request failed";
              expect(title).toContain(expectedWarning);
              expect(fs.readFileSync(business, "utf8")).toBe(
                "keep this file\n",
              );
              if (route === "rollback-abandon") return options[2];
              if (route === "rollback-retry") return options[1];
              return options[0];
            }
            expect(title).toContain("Stop failed for owned-a");
            return options.find((option) =>
              option.startsWith(
                route === "native" ? "Retry this stop" : "Skip this stop",
              ),
            );
          },
          async custom(factory) {
            return new Promise((resolve, reject) => {
              Promise.resolve(
                factory(
                  { requestRender() {} } as Parameters<typeof factory>[0],
                  ui.theme,
                  {
                    matches(data: string, key: string) {
                      return data === "\r" && key === "tui.select.confirm";
                    },
                  } as Parameters<typeof factory>[2],
                  resolve,
                ),
              )
                .then((picker) => {
                  expect(picker.render(84).join("\n")).toContain(
                    "Enter confirms 0",
                  );
                  expect(picker.render(84).join("\n")).not.toContain("foreign");
                  picker.handleInput?.("\t");
                  picker.handleInput?.("\r");
                })
                .catch(reject);
            });
          },
        },
        "tui",
      );
      if (route.startsWith("foreign-")) {
        await b.session.prompt("/fixture-seed");
        const service = readGoalWorkflowService(
          await loadGoalWorkflowPeerFacet(),
          b.manager.getSessionId(),
        );
        const other = service.getIdentity()?.goalId;
        expect(other && other !== paused.id).toBeTruthy();
        projectRecords(root).bindGoal({ ...binding, goalId: other! });
        const records = readActiveGoalFiles(storage);
        const confirm = vi.fn(async () => true);
        const select = vi.fn(
          async (_title: string, options: string[]) => options[1],
        );
        b.session.extensionRunner.setUIContext(
          { ...ui, confirm, select },
          "tui",
        );
        await b.session.prompt(
          route === "foreign-native-clear"
            ? "/goal-clear"
            : "/opsx:flow cancel change-a",
        );
        expect(confirm).toHaveBeenCalledTimes(
          route === "foreign-native-clear" ? 1 : 0,
        );
        expect(select).not.toHaveBeenCalled();
        expect(stopRequests).toEqual([]);
        expect(readActiveGoalFiles(storage)).toEqual(records);
        expect(fs.readFileSync(business, "utf8")).toBe("keep this file\n");
        expect(b.profile()).toBe("opsx-agent");
        return;
      }
      if (route === "role-only-clear" || route === "role-only-switch") {
        const generation = b.generation();
        b.manager.appendCustomEntry("active_agent", { name: "operator-role" });
        expect(b.generation()).toBe(generation);
        expect(b.profile()).toBe("opsx-agent");
        if (route === "role-only-switch") {
          const switched = await b.session.extensionRunner.emit({
            type: "session_before_switch",
            reason: "new",
          });
          expect(switched?.cancel).not.toBe(true);
          expect(readActiveGoalFiles(storage)).toMatchObject([
            { id: paused.id },
          ]);
        } else {
          await b.session.prompt("/goal-clear");
          expect(readActiveGoalFiles(storage)).toEqual([]);
        }
        expect(b.profile()).toBe("operator");
        expect(
          b.manager
            .getBranch()
            .findLast(
              (row) =>
                row.type === "custom" && row.customType === "active_agent",
            ),
        ).toMatchObject({ data: { name: "operator-role" } });
        return;
      }
      if (route === "policy-reapplied-switch") {
        b.changePolicy("opsx-agent");
        const appliedGeneration = b.generation();
        const result = await b.session.extensionRunner.emit({
          type: "session_before_switch",
          reason: "new",
        });
        expect(result?.cancel).not.toBe(true);
        expect(b.profile()).toBe("opsx-agent");
        expect(b.generation()).toBe(appliedGeneration);
        expect(
          b.manager
            .getBranch()
            .findLast(
              (row) =>
                row.type === "custom" && row.customType === "active_agent",
            ),
        ).toMatchObject({ data: { name: null } });
        return;
      }
      if (route === "policy-reapplied") b.changePolicy("opsx-agent");
      if (route === "policy-changed") b.changePolicy();
      const appliedGeneration = b.generation();
      if (route === "policy-unavailable") {
        b.setPolicyReadable(false);
        const switched = await b.session.extensionRunner.emit({
          type: "session_before_switch",
          reason: "new",
        });
        expect(switched?.cancel).toBe(true);
        expect(b.profile()).toBe("opsx-agent");
      }
      await b.session.prompt(
        route === "policy-changed" || route === "native-rollback-pending"
          ? "/goal-clear"
          : "/opsx:flow cancel change-a",
      );
      b.setPolicyReadable(true);
      if (route === "policy-reapplied" || route === "policy-changed")
        expect(b.generation()).toBe(appliedGeneration);
      expect(stopRequests).toEqual(
        route === "native" ? ["owned-a", "owned-a"] : ["owned-a"],
      );
      expect(rollbackWarnings).toHaveLength(
        rollingBack && route !== "rollback" ? 1 : 0,
      );
      if (keepsGoal) {
        expect(readActiveGoalFiles(storage)).toMatchObject([{ id: paused.id }]);
        expect(b.profile()).toBe("opsx-agent");
        expect(
          b.manager
            .getBranch()
            .findLast(
              (row) =>
                row.type === "custom" && row.customType === "active_agent",
            ),
        ).toMatchObject({ data: { name: "opsx-agent" } });
      } else {
        expect(readActiveGoalFiles(storage)).toEqual([]);
        expect(b.profile()).toBe(restoredProfile);
        expect(
          b.manager
            .getBranch()
            .findLast(
              (row) =>
                row.type === "custom" && row.customType === "active_agent",
            ),
        ).toMatchObject({ data: { name: null } });
      }
      expect(fs.readFileSync(business, "utf8")).toBe(
        willRollback ? "baseline\n" : "keep this file\n",
      );
      if (willRollback) {
        const archive = path.join(goalsRoot, "archived");
        const backup = fs
          .readdirSync(archive)
          .find((name) => name.includes("rollback"));
        expect(backup).toBeDefined();
        const patch = fs
          .readdirSync(path.join(archive, backup!))
          .find((name) => name.endsWith(".patch"));
        expect(
          fs.readFileSync(path.join(archive, backup!, patch!), "utf8"),
        ).toContain("+keep this file");
      }
      const closeB = closers.pop();
      if (!closeB) throw new Error("No session cleanup");
      await closeB();
      expect(b.profile()).toBe(restoredProfile);
      expect(errors).toEqual([]);
    } finally {
      for (const close of closers.reverse()) await close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  15000,
);
