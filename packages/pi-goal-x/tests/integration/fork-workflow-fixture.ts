import { pathToFileURL } from "node:url";
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createGoalCore } from "../../extensions/goal-state.ts";
import { registerGoalCommands } from "../../extensions/goal-commands.ts";
import { registerGoalEvents } from "../../extensions/goal-events.ts";
import { getGoalWorkflowControl } from "../../extensions/goal-workflow-control.ts";

const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(
  process.env.OPSX_TEST_SDK_ENTRY ?? "@earendil-works/pi-coding-agent"
);
type Factory = Parameters<ExtensionUIContext["custom"]>[0];
type DialogFactory<T> = (
  tui: Parameters<Factory>[0],
  theme: Parameters<Factory>[1],
  bindings: Parameters<Factory>[2],
  done: (value: T) => void,
) => ReturnType<Factory>;
const previous = process.env.PI_CODING_AGENT_DIR;
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
});

// Actual core, native private command handlers, scheduler, storage and SDK ctx.
// The fixture setup calls native creation; consumers see only the public facade.
export async function fixture(
  maxAutonomousRuns = 1,
  options: {
    setup?: (core: ReturnType<typeof createGoalCore>) => void;
    legacySkip?: boolean;
    settings?: Record<string, unknown>;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-workflow-control-"));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir);
  fs.mkdirSync(path.join(root, ".pi"));
  const goalsRoot = path.join(root, "goals");
  fs.writeFileSync(
    path.join(root, ".pi", "pi-goal-x-settings.json"),
    JSON.stringify({ goalsRoot, maxAutonomousRuns, ...options.settings }),
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const runtime = await sdk.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: path.join(agentDir, "models.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  let baseUi: ExtensionUIContext | undefined;
  let bufferedIdentity: ReturnType<
    NonNullable<ReturnType<typeof getGoalWorkflowControl>>["getIdentity"]
  >;
  const loader = new sdk.DefaultResourceLoader({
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
        options.setup?.(core);
        pi.on("session_start", async (_event, ctx) => {
          baseUi = ctx.ui;
          core.lifecycle.create(
            {
              objective: "Ordinary fixture goal without opsx marker",
              skipAuditor: options.legacySkip,
              autoContinue: false,
              sisyphus: false,
            },
            ctx,
            false,
          );
        });
        pi.registerCommand("fixture-other-goal", {
          description: "Fixture setup",
          handler: async (_args, ctx) => {
            core.lifecycle.create(
              {
                objective: "Other fixture goal",
                autoContinue: false,
                sisyphus: false,
              },
              ctx,
              false,
            );
          },
        });
        pi.registerCommand("fixture-exhaust-budget", {
          description: "Seed actual native spent budget",
          handler: async (_args, ctx) => {
            assert.ok(
              core.goalService.apply(ctx, {
                mutate: (g) => ({
                  ...g,
                  tokenBudget: 1,
                  usage: { ...g.usage, tokensUsed: 1 },
                }),
              }).ok,
            );
          },
        });
        pi.registerCommand("fixture-buffer-aba", {
          description: "Exercise actual GoalService turn buffering",
          handler: async (_args, ctx) => {
            core.goalService.beginTurn(ctx, core.state.focusedGoalId);
            assert.ok(
              core.goalService.apply(ctx, {
                mutate: (g) => ({ ...g, objective: "First buffered revision" }),
              }).ok,
            );
            const nativeRevision = core.state.goal?.revision;
            bufferedIdentity = getGoalWorkflowControl(
              ctx.sessionManager.getSessionId(),
            )?.getIdentity();
            assert.ok(bufferedIdentity);
            assert.ok(
              core.goalService.apply(ctx, {
                mutate: (g) => ({
                  ...g,
                  objective: "Second buffered revision",
                }),
              }).ok,
            );
            core.goalService.flushTurn(ctx);
            assert.equal(
              core.state.goal?.revision,
              nativeRevision,
              "native numeric revision repeats across flush",
            );
          },
        });
        pi.registerCommand("fixture-buffer-paused", {
          description: "Exercise an idle pause with residual native accounting",
          handler: async (_args, ctx) => {
            assert.equal(core.state.goal?.status, "paused");
            core.goalService.beginTurn(ctx, core.state.focusedGoalId);
            assert.ok(
              core.goalService.apply(ctx, {
                mutate: (g) => ({
                  ...g,
                  usage: { ...g.usage, tokensUsed: g.usage.tokensUsed + 12 },
                }),
              }).ok,
            );
            assert.ok(core.goalService.isTurnBuffered());
          },
        });
        pi.registerCommand("fixture-unfocus", {
          description: "Fixture setup",
          handler: async (_args, ctx) => {
            core.focus.setFocus(null, ctx, "unfocused");
          },
        });
      },
    ],
  });
  await loader.reload();
  const manager = sdk.SessionManager.create(root, path.join(root, "sessions"));
  const { session } = await sdk.createAgentSession({
    cwd: root,
    agentDir,
    modelRuntime: runtime,
    sessionManager: manager,
    resourceLoader: loader,
    tools: [],
    settingsManager: sdk.SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
    } finally {
      session.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  closers.push(close);
  const errors: string[] = [];
  await session.bindExtensions({
    mode: "print",
    onError: (e) => errors.push(e.error),
    abortHandler: () => {
      void session.abort();
    },
  });
  assert.deepEqual(errors, []);
  const control = getGoalWorkflowControl(manager.getSessionId());
  assert.ok(control);
  assert.ok(control.getIdentity());
  return {
    root,
    goalsRoot,
    session,
    control,
    close,
    sessionId: manager.getSessionId(),
    entries: () => manager.getEntries(),
    bufferedIdentity: () => bufferedIdentity,
    async driveDialog(keys: string[]) {
      // Deterministic real-component keyboard driver; NOT live TUI evidence.
      const entry =
        process.env.OPSX_TEST_SDK_ENTRY ??
        import.meta.resolve("@earendil-works/pi-coding-agent");
      const url = entry.startsWith("file:")
        ? new URL(entry)
        : pathToFileURL(entry);
      const bindings: { KeybindingsManager: new () => Parameters<Factory>[2] } =
        await import(
          new URL(
            url.pathname.endsWith(".ts")
              ? "./core/keybindings.ts"
              : "./core/keybindings.js",
            url,
          ).href
        );
      assert.ok(baseUi);
      const ui = baseUi;
      session.extensionRunner.setUIContext(
        {
          ...ui,
          async custom<T>(factory: DialogFactory<T>): Promise<T> {
            return new Promise<T>((resolve, reject) => {
              const tui = new TuiMainScreen(new ProcessTerminal());
              Promise.resolve(
                factory(
                  tui,
                  ui.theme,
                  new bindings.KeybindingsManager(),
                  resolve,
                ),
              )
                .then((component) => {
                  try {
                    for (const key of keys) component.handleInput?.(key);
                  } finally {
                    component.dispose?.();
                    tui.stop();
                  }
                })
                .catch(reject);
            });
          },
        },
        "tui",
      );
    },
  };
}
