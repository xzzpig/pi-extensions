import { createEventBus } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { registerSandboxService } from "@xzzpig/pi-sandbox/service";

import { PERMISSION_PROFILE_ENV } from "../src/broadcast.ts";
import registerAgentRoleExtension from "../src/extension.ts";

interface SessionEntryLike {
  type?: string;
  customType?: string;
  data?: { name?: unknown };
}

const originalHome = process.env.HOME;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const PILL_API_SYMBOL = Symbol.for("pi-starline.pill-api.v1");
const originalPillApiDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  PILL_API_SYMBOL,
);
const roots: string[] = [];

afterEach(() => {
  delete process.env[PERMISSION_PROFILE_ENV];
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalPillApiDescriptor)
    Object.defineProperty(
      globalThis,
      PILL_API_SYMBOL,
      originalPillApiDescriptor,
    );
  else delete (globalThis as Record<PropertyKey, unknown>)[PILL_API_SYMBOL];
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

/**
 * Point the global agent dir at a temp dir holding a pi-permission-system
 * config, so profile-name validation sees the same registry a user would have.
 */
function useAgentDir(config: Record<string, unknown>): string {
  const root = tempRoot("pi-agent-role-agent-");
  const dir = path.join(root, "extensions", "pi-permission-system");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  process.env.PI_CODING_AGENT_DIR = root;
  return root;
}

interface HarnessOptions {
  cwd?: string;
  entries?: SessionEntryLike[];
  trusted?: boolean;
  hasUI?: boolean;
  mode?: string;
  statusThrows?: boolean;
  /** Only this status key throws, so per-key isolation can be checked. */
  statusThrowsForKey?: string;
  /** Value the picker resolves with; omit to simulate a cancelled picker. */
  pick?: string;
  holdPicker?: Promise<undefined>;
}

function createHarness(options: HarnessOptions = {}) {
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: ExtensionContext) => unknown>
  >();
  const commands = new Map<
    string,
    {
      description?: string;
      handler: (args: string, ctx: ExtensionContext) => Promise<void>;
    }
  >();
  const appended: Array<{ customType: string; data: unknown }> = [];
  const notified: Array<{ message: string; type: string }> = [];
  const statuses = new Map<string, string>();
  const statusUpdates: Array<{ key: string; text: string | undefined }> = [];
  const pickerTitles: string[] = [];
  const pickerScreens: string[] = [];

  const pi = {
    events: createEventBus(),
    appendEntry(customType: string, data?: unknown) {
      appended.push({ customType, data });
    },
    registerCommand(
      name: string,
      definition: {
        description?: string;
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      },
    ) {
      commands.set(name, definition);
    },
    on(
      event: string,
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ) {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: options.cwd ?? tempRoot("pi-agent-role-project-"),
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    isProjectTrusted: () => options.trusted ?? false,
    sessionManager: {
      getEntries: () => options.entries ?? [],
      getSessionId: () => "session-1",
    },
    ui: {
      notify(message: string, type: string) {
        notified.push({ message, type });
      },
      setStatus(key: string, text: string | undefined) {
        if (options.statusThrows || key === options.statusThrowsForKey)
          throw new Error("no theme available");
        statusUpdates.push({ key, text });
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
      // The picker UI itself is covered by ui.test.ts; here only the command
      // flow matters, so the dialog records its title and resolves with the
      // scripted choice (or a cancelled picker when none is scripted).
      custom: (factory: unknown) => {
        const create = factory as (
          tui: { requestRender(): void },
          theme: { fg(color: string, value: string): string },
          keybindings: unknown,
          done: (value: unknown) => void,
        ) => { render(width: number): string[] };
        const component = create(
          {
            requestRender() {
              pickerScreens.push(component.render(120).join("\n"));
            },
          },
          { fg: (_color, value) => value },
          {},
          () => {},
        );
        pickerScreens.push(component.render(120).join("\n"));
        const title = component.render(120)[0];
        if (title) pickerTitles.push(title);
        return options.holdPicker ?? Promise.resolve(options.pick);
      },
    },
  } as unknown as ExtensionContext;

  registerAgentRoleExtension(pi);
  const setPick = (value: string | undefined): void => {
    options.pick = value;
  };
  return {
    pi,
    ctx,
    handlers,
    commands,
    appended,
    notified,
    statuses,
    statusUpdates,
    pickerScreens,
    pickerTitles,
    setPick,
  };
}

async function runSessionStart(
  harness: ReturnType<typeof createHarness>,
  reason = "startup",
): Promise<void> {
  const handler = harness.handlers.get("session_start")?.[0];
  expect(handler).toBeDefined();
  await handler?.({ reason }, harness.ctx);
}

async function runSessionShutdown(
  harness: ReturnType<typeof createHarness>,
): Promise<void> {
  const handler = harness.handlers.get("session_shutdown")?.[0];
  expect(handler).toBeDefined();
  await handler?.({}, harness.ctx);
}

function writeProjectAgent(cwd: string, name: string): void {
  const dir = path.join(cwd, ".pi", "agents");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${name}.md`),
    `---\nname: ${name}\ndescription: Project helper\n---\n\nProject prompt.\n`,
  );
}

interface FakePillActionContext {
  ctx: ExtensionContext;
}

type FakePillAction = (context: FakePillActionContext) => void | Promise<void>;

interface PillApiOptions {
  registerThrows?: boolean;
  registerThrowsFor?: readonly string[];
  disposeThrows?: boolean;
}

function installPillApi(options: PillApiOptions = {}) {
  const registrations = new Map<string, FakePillAction>();
  const registerCalls: string[] = [];
  const disposeCalls: string[] = [];

  const api = {
    version: 1,
    register(key: string, action: FakePillAction): () => void {
      registerCalls.push(key);
      if (options.registerThrows || options.registerThrowsFor?.includes(key))
        throw new Error(`register ${key} failed`);
      registrations.set(key, action);
      return () => {
        disposeCalls.push(key);
        if (options.disposeThrows) throw new Error(`dispose ${key} failed`);
        if (registrations.get(key) === action) registrations.delete(key);
      };
    },
  };

  (globalThis as Record<PropertyKey, unknown>)[PILL_API_SYMBOL] = api;

  return { api, registrations, registerCalls, disposeCalls };
}

async function invokePillAction(
  registrations: Map<string, FakePillAction>,
  key: string,
  ctx: ExtensionContext,
): Promise<void> {
  const action = registrations.get(key);
  expect(action).toBeDefined();
  await action?.({ ctx });
}

describe("session role extension", () => {
  it("clears an active_agent identity left by an earlier session", async () => {
    const harness = createHarness({
      entries: [
        {
          type: "custom",
          customType: "active_agent",
          data: { name: "worker" },
        },
      ],
    });

    await runSessionStart(harness);

    expect(harness.appended).toEqual([
      { customType: "active_agent", data: { name: null } },
    ]);
  });

  it("does not write an identity entry when none was persisted", async () => {
    const harness = createHarness({
      entries: [{ type: "message" }, { type: "custom", customType: "other" }],
    });

    await runSessionStart(harness);

    expect(harness.appended).toEqual([]);
  });

  it("leaves an already-cleared identity alone", async () => {
    const harness = createHarness({
      entries: [
        {
          type: "custom",
          customType: "active_agent",
          data: { name: "worker" },
        },
        { type: "custom", customType: "active_agent", data: { name: null } },
      ],
    });

    await runSessionStart(harness);

    expect(harness.appended).toEqual([]);
  });
});

describe("role commands", () => {
  it("applies an explicit permission profile without a trust gate", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const harness = createHarness({ trusted: false });
    const command = harness.commands.get("permission-profile");
    expect(command).toBeDefined();

    await command?.handler("locked", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(harness.appended).toEqual([]);
    expect(harness.notified).toEqual([]);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });
  });

  it("rejects an unknown permission profile before touching the selection", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const harness = createHarness();
    const command = harness.commands.get("permission-profile");

    await command?.handler("not-a-profile", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBeUndefined();
    expect(harness.appended).toEqual([]);
    expect(harness.statusUpdates).toEqual([]);
    expect(harness.notified).toEqual([
      {
        message: expect.stringContaining(
          "Unknown permission profile",
        ) as string,
        type: "error",
      },
    ]);
  });

  it("clears the permission profile with the none keyword", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const harness = createHarness();
    const command = harness.commands.get("permission-profile");
    process.env[PERMISSION_PROFILE_ENV] = "locked";

    await command?.handler("none", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBeUndefined();
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });
  });

  it("rejects a project-scoped agent while the project is untrusted", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-untrusted-");
    writeProjectAgent(cwd, "project-helper");
    const harness = createHarness({ cwd, trusted: false });
    const command = harness.commands.get("role");

    await command?.handler("project-helper", harness.ctx);

    expect(harness.appended).toEqual([]);
    expect(harness.notified).toEqual([
      {
        message: expect.stringContaining("not trusted") as string,
        type: "error",
      },
    ]);
  });

  it("adopts a project-scoped agent once the project is trusted", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-trusted-");
    writeProjectAgent(cwd, "project-helper");
    const harness = createHarness({ cwd, trusted: true });
    const command = harness.commands.get("role");

    await command?.handler("project-helper", harness.ctx);

    expect(harness.appended).toEqual([
      { customType: "active_agent", data: { name: "project-helper" } },
    ]);
    expect(harness.notified).toEqual([]);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 project-helper",
    });
    expect(harness.statusUpdates).toContainEqual({
      key: "role-sandbox",
      text: undefined,
    });
    expect(harness.statusUpdates).toContainEqual({
      key: "role-permission",
      text: undefined,
    });
  });

  it("clears an adopted agent with the none argument", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-clear-");
    writeProjectAgent(cwd, "project-helper");
    const harness = createHarness({ cwd, trusted: true });
    const command = harness.commands.get("role");

    await command?.handler("project-helper", harness.ctx);
    await command?.handler("none", harness.ctx);

    expect(harness.appended).toEqual([
      { customType: "active_agent", data: { name: "project-helper" } },
      { customType: "active_agent", data: { name: null } },
    ]);
    expect(harness.notified).toEqual([]);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });
  });

  it("reports an unknown agent reference", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const harness = createHarness({ trusted: true });
    const command = harness.commands.get("role");

    await command?.handler("does-not-exist", harness.ctx);

    expect(harness.appended).toEqual([]);
    expect(harness.notified).toEqual([
      {
        message: expect.stringContaining("Unknown agent") as string,
        type: "error",
      },
    ]);
  });

  it("refuses to pick a role without a UI", async () => {
    const harness = createHarness({ hasUI: false });
    const command = harness.commands.get("role");

    await command?.handler("", harness.ctx);

    expect(harness.notified).toEqual([
      {
        message: expect.stringContaining("interactive session") as string,
        type: "warning",
      },
    ]);
  });
});

describe("role footer status", () => {
  it("publishes three none entries when a session starts with no role", async () => {
    const harness = createHarness();

    await runSessionStart(harness);

    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });
  });

  it("shows a still-selected environment profile after clearing a stale identity on resume", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const harness = createHarness({
      entries: [
        {
          type: "custom",
          customType: "active_agent",
          data: { name: "worker" },
        },
      ],
    });
    const command = harness.commands.get("permission-profile");
    await command?.handler("locked", harness.ctx);
    expect(harness.statuses.get("role-permission")).toBe("🔑 locked");

    await runSessionStart(harness, "resume");

    expect(harness.appended.at(-1)).toEqual({
      customType: "active_agent",
      data: { name: null },
    });
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });
  });

  it("publishes explicit sandbox and permission selections under separate keys", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    let selected: string | undefined;
    const dispose = registerSandboxService("session-1", {
      getProfile: () => selected,
      setProfile: async (name) => {
        selected = name;
        return { ok: true };
      },
      listProfiles: () => ["role-strict"],
      getPolicySnapshot: () => {
        throw new Error("Profile selection does not read policy snapshots");
      },
    });
    try {
      const harness = createHarness();

      await harness.commands
        .get("sandbox-profile")
        ?.handler("role-strict", harness.ctx);
      await harness.commands
        .get("permission-profile")
        ?.handler("locked", harness.ctx);

      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 none",
        "role-sandbox": "🛡️ role-strict",
        "role-permission": "🔑 locked",
      });
    } finally {
      dispose();
    }
  });

  it("shows sandbox deviations after adopting an agent", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-status-agent-");
    writeProjectAgent(cwd, "project-helper");
    let selected: string | undefined;
    const dispose = registerSandboxService("session-1", {
      getProfile: () => selected,
      setProfile: async (name) => {
        selected = name;
        return { ok: true };
      },
      listProfiles: () => ["role-strict"],
      getPolicySnapshot: () => {
        throw new Error("Profile selection does not read policy snapshots");
      },
    });
    try {
      const harness = createHarness({ cwd, trusted: true });
      const role = harness.commands.get("role");
      await role?.handler("project-helper", harness.ctx);
      await harness.commands
        .get("sandbox-profile")
        ?.handler("role-strict", harness.ctx);

      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 project-helper",
        "role-sandbox": "🛡️ role-strict",
      });
      expect(harness.statusUpdates).toContainEqual({
        key: "role-sandbox",
        text: undefined,
      });
      expect(harness.statusUpdates).toContainEqual({
        key: "role-permission",
        text: undefined,
      });
    } finally {
      dispose();
    }
  });

  it("restores the three entries after clearing the agent, keeping retained overrides", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-status-clear-");
    writeProjectAgent(cwd, "project-helper");
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const harness = createHarness({ cwd, trusted: true });
    const role = harness.commands.get("role");
    await role?.handler("project-helper", harness.ctx);
    await harness.commands
      .get("permission-profile")
      ?.handler("locked", harness.ctx);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 project-helper",
      "role-permission": "🔑 locked",
    });

    await role?.handler("none", harness.ctx);

    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });
  });

  it("skips the footer outside the interactive mode", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const harness = createHarness({ mode: "print" });
    const command = harness.commands.get("permission-profile");

    await command?.handler("locked", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(harness.statusUpdates).toEqual([]);
    expect(harness.statuses.size).toBe(0);
  });

  it("skips the footer on session start in json mode", async () => {
    const harness = createHarness({ mode: "json" });

    await runSessionStart(harness);

    expect(harness.statusUpdates).toEqual([]);
    expect(harness.statuses.size).toBe(0);
  });

  it("tolerates a failing status write without skipping broadcasts", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const harness = createHarness({ statusThrows: true });
    const command = harness.commands.get("permission-profile");

    await command?.handler("locked", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(harness.appended).toEqual([]);
    expect(harness.notified).toEqual([]);
    expect(harness.statusUpdates).toEqual([]);
  });

  it("isolates a failing status key from the other keys and broadcasts", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const harness = createHarness({ statusThrowsForKey: "role" });
    const command = harness.commands.get("permission-profile");

    await command?.handler("locked", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(harness.appended).toEqual([]);
    expect(harness.notified).toEqual([]);
    expect(harness.statuses.has("role")).toBe(false);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });
  });
});

describe("picker flows and sandbox profile selection", () => {
  it("adopts the agent chosen in the /role picker", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-picker-");
    writeProjectAgent(cwd, "project-helper");
    const harness = createHarness({
      cwd,
      trusted: true,
      pick: "project-helper",
    });
    const command = harness.commands.get("role");

    await command?.handler("", harness.ctx);

    expect(harness.appended).toEqual([
      { customType: "active_agent", data: { name: "project-helper" } },
    ]);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 project-helper",
    });
  });

  it("does nothing when the picker is cancelled", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-cancel-");
    writeProjectAgent(cwd, "project-helper");
    const harness = createHarness({ cwd, trusted: true });
    const command = harness.commands.get("role");

    await command?.handler("", harness.ctx);

    expect(harness.appended).toEqual([]);
    expect(harness.statuses.get("role")).toBe("👤 none");
  });

  it("applies a known sandbox profile through the session service", async () => {
    const root = tempRoot("pi-agent-role-sandbox-");
    const calls: Array<string | undefined> = [];
    const dispose = registerSandboxService("session-1", {
      getProfile: () => calls.at(-1),
      setProfile: async (profileName) => {
        calls.push(profileName);
        return { ok: true };
      },
      listProfiles: () => ["role-strict"],
      getPolicySnapshot: () => {
        throw new Error("Profile selection does not read policy snapshots");
      },
    });
    try {
      const harness = createHarness({ cwd: root });
      const command = harness.commands.get("sandbox-profile");

      await command?.handler("role-strict", harness.ctx);

      expect(calls).toEqual(["role-strict"]);
      expect(harness.notified).toEqual([]);
      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 none",
        "role-sandbox": "🛡️ role-strict",
        "role-permission": "🔑 none",
      });
    } finally {
      dispose();
    }
  });

  it("rejects an unknown sandbox profile before touching the selection", async () => {
    const root = tempRoot("pi-agent-role-sandbox-");
    const calls: Array<string | undefined> = [];
    const dispose = registerSandboxService("session-1", {
      getProfile: () => calls.at(-1),
      setProfile: async (profileName) => {
        calls.push(profileName);
        return { ok: true };
      },
      listProfiles: () => ["role-strict"],
      getPolicySnapshot: () => {
        throw new Error("Profile selection does not read policy snapshots");
      },
    });
    try {
      const harness = createHarness({ cwd: root });
      const command = harness.commands.get("sandbox-profile");

      await command?.handler("bogus", harness.ctx);

      expect(calls).toEqual([]);
      expect(harness.statusUpdates).toEqual([]);
      expect(harness.notified).toEqual([
        {
          message: expect.stringContaining("Unknown sandbox profile") as string,
          type: "error",
        },
      ]);
    } finally {
      dispose();
    }
  });

  it("reports an unavailable pi-sandbox instead of pretending to apply a profile", async () => {
    const harness = createHarness();
    const command = harness.commands.get("sandbox-profile");

    await command?.handler("role-strict", harness.ctx);

    expect(harness.statusUpdates).toEqual([]);
    expect(harness.notified).toEqual([
      {
        message: expect.stringContaining(
          "pi-sandbox is not available",
        ) as string,
        type: "error",
      },
    ]);
  });
});

describe("pill click actions", () => {
  it("registers the three independent status keys on TUI session start", async () => {
    const pill = installPillApi();
    const harness = createHarness();

    await runSessionStart(harness);

    expect(pill.registerCalls).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
    ]);
    expect([...pill.registrations.keys()]).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
    ]);
    expect(pill.registrations.has("sandbox")).toBe(false);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });
  });

  it("opens the role picker from the role pill, cancels, confirms, and clears", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-pill-role-");
    writeProjectAgent(cwd, "project-helper");
    const pill = installPillApi();
    const harness = createHarness({ cwd, trusted: true });
    await runSessionStart(harness);

    await invokePillAction(pill.registrations, "role", harness.ctx);
    expect(harness.pickerTitles).toEqual(["Session role"]);
    expect(harness.appended).toEqual([]);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });

    harness.setPick("project-helper");
    await invokePillAction(pill.registrations, "role", harness.ctx);
    expect(harness.pickerTitles).toEqual(["Session role", "Session role"]);
    expect(harness.appended).toEqual([
      { customType: "active_agent", data: { name: "project-helper" } },
    ]);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 project-helper",
    });
    expect(harness.statusUpdates).toContainEqual({
      key: "role-sandbox",
      text: undefined,
    });
    expect(harness.statusUpdates).toContainEqual({
      key: "role-permission",
      text: undefined,
    });

    harness.setPick("__none__");
    await invokePillAction(pill.registrations, "role", harness.ctx);
    expect(harness.appended).toEqual([
      { customType: "active_agent", data: { name: "project-helper" } },
      { customType: "active_agent", data: { name: null } },
    ]);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });
  });

  it("keeps the sandbox pill available and clickable when the native sandbox status is hidden", async () => {
    const root = tempRoot("pi-agent-role-sandbox-");
    const calls: Array<string | undefined> = [];
    const dispose = registerSandboxService("session-1", {
      getProfile: () => calls.at(-1),
      setProfile: async (profileName) => {
        calls.push(profileName);
        return { ok: true };
      },
      listProfiles: () => ["role-strict"],
      getPolicySnapshot: () => {
        throw new Error("Profile selection does not read policy snapshots");
      },
    });
    try {
      const pill = installPillApi();
      const harness = createHarness({ cwd: root, pick: "role-strict" });
      const nativeSandboxStatus = "sandbox: read-only";
      harness.ctx.ui.setStatus("sandbox", nativeSandboxStatus);
      await runSessionStart(harness);

      expect(pill.registerCalls).toEqual([
        "role",
        "role-sandbox",
        "role-permission",
      ]);
      expect(pill.registrations.has("role-sandbox")).toBe(true);
      expect(pill.registrations.has("sandbox")).toBe(false);
      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 none",
        "role-sandbox": "🛡️ none",
        "role-permission": "🔑 none",
        sandbox: nativeSandboxStatus,
      });

      // Starline's exact-key placements filter the bar without removing statuses.
      const placements: Record<string, string> = { sandbox: "off" };
      const visibleStatuses = () =>
        Object.fromEntries(
          [...harness.statuses].filter(([key]) => placements[key] !== "off"),
        );
      expect(visibleStatuses()).toEqual({
        role: "👤 none",
        "role-sandbox": "🛡️ none",
        "role-permission": "🔑 none",
      });
      expect(visibleStatuses()).not.toHaveProperty("sandbox");
      expect(harness.statuses.get("sandbox")).toBe(nativeSandboxStatus);

      await invokePillAction(pill.registrations, "role-sandbox", harness.ctx);

      expect(harness.pickerTitles).toEqual(["Sandbox profile"]);
      expect(calls).toEqual(["role-strict"]);
      expect(visibleStatuses()).toEqual({
        role: "👤 none",
        "role-sandbox": "🛡️ role-strict",
        "role-permission": "🔑 none",
      });
      expect(harness.statuses.get("sandbox")).toBe(nativeSandboxStatus);
      expect(
        harness.statusUpdates.filter((update) => update.key === "sandbox"),
      ).toEqual([{ key: "sandbox", text: nativeSandboxStatus }]);
    } finally {
      dispose();
    }
  });

  it("opens the sandbox picker from the sandbox pill, cancels, confirms, and clears", async () => {
    const root = tempRoot("pi-agent-role-sandbox-");
    const calls: Array<string | undefined> = [];
    const dispose = registerSandboxService("session-1", {
      getProfile: () => calls.at(-1),
      setProfile: async (profileName) => {
        calls.push(profileName);
        return { ok: true };
      },
      listProfiles: () => ["role-strict"],
      getPolicySnapshot: () => {
        throw new Error("Profile selection does not read policy snapshots");
      },
    });
    try {
      const pill = installPillApi();
      const harness = createHarness({ cwd: root });
      await runSessionStart(harness);

      await invokePillAction(pill.registrations, "role-sandbox", harness.ctx);
      expect(harness.pickerTitles).toEqual(["Sandbox profile"]);
      expect(calls).toEqual([]);
      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 none",
        "role-sandbox": "🛡️ none",
        "role-permission": "🔑 none",
      });

      harness.setPick("role-strict");
      await invokePillAction(pill.registrations, "role-sandbox", harness.ctx);
      expect(calls).toEqual(["role-strict"]);
      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 none",
        "role-sandbox": "🛡️ role-strict",
        "role-permission": "🔑 none",
      });

      harness.setPick("__none__");
      await invokePillAction(pill.registrations, "role-sandbox", harness.ctx);
      expect(calls).toEqual(["role-strict", undefined]);
      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 none",
        "role-sandbox": "🛡️ none",
        "role-permission": "🔑 none",
      });
    } finally {
      dispose();
    }
  });

  it("keeps the unavailable sandbox notice when the sandbox pill is clicked without pi-sandbox", async () => {
    const pill = installPillApi();
    const harness = createHarness();
    await runSessionStart(harness);

    await invokePillAction(pill.registrations, "role-sandbox", harness.ctx);

    expect(harness.pickerTitles).toEqual([]);
    expect(harness.statusUpdates).toHaveLength(3);
    expect(harness.notified).toEqual([
      {
        message: expect.stringContaining(
          "pi-sandbox is not available",
        ) as string,
        type: "error",
      },
    ]);
  });

  it("opens the permission picker from the permission pill, cancels, confirms, and clears", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const pill = installPillApi();
    const harness = createHarness();
    await runSessionStart(harness);

    await invokePillAction(pill.registrations, "role-permission", harness.ctx);
    expect(harness.pickerTitles).toEqual(["Permission profile"]);
    expect(process.env[PERMISSION_PROFILE_ENV]).toBeUndefined();
    expect(harness.statuses.get("role-permission")).toBe("🔑 none");

    harness.setPick("locked");
    await invokePillAction(pill.registrations, "role-permission", harness.ctx);
    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });

    harness.setPick("__none__");
    await invokePillAction(pill.registrations, "role-permission", harness.ctx);
    expect(process.env[PERMISSION_PROFILE_ENV]).toBeUndefined();
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });
  });

  it("reports a permission registry error from the permission pill", async () => {
    const root = tempRoot("pi-agent-role-bad-permissions-");
    const dir = path.join(root, "extensions", "pi-permission-system");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "config.json"), "{not-json");
    process.env.PI_CODING_AGENT_DIR = root;
    const pill = installPillApi();
    const harness = createHarness();
    await runSessionStart(harness);

    await invokePillAction(pill.registrations, "role-permission", harness.ctx);

    expect(harness.pickerTitles).toEqual([]);
    expect(harness.notified).toEqual([
      {
        message: expect.stringContaining("Could not read") as string,
        type: "error",
      },
    ]);
  });

  it("withdraws only the two profile status keys when an agent is adopted while keeping actions callable", async () => {
    const home = tempRoot("pi-agent-role-home-");
    process.env.HOME = home;
    const cwd = tempRoot("pi-agent-role-pill-agent-");
    writeProjectAgent(cwd, "project-helper");
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const calls: Array<string | undefined> = [];
    const dispose = registerSandboxService("session-1", {
      getProfile: () => calls.at(-1),
      setProfile: async (profileName) => {
        calls.push(profileName);
        return { ok: true };
      },
      listProfiles: () => ["role-strict"],
      getPolicySnapshot: () => {
        throw new Error("Profile selection does not read policy snapshots");
      },
    });
    try {
      const pill = installPillApi();
      const harness = createHarness({
        cwd,
        trusted: true,
        pick: "project-helper",
      });
      await runSessionStart(harness);

      await invokePillAction(pill.registrations, "role", harness.ctx);

      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 project-helper",
      });
      expect(harness.statusUpdates).toContainEqual({
        key: "role-sandbox",
        text: undefined,
      });
      expect(harness.statusUpdates).toContainEqual({
        key: "role-permission",
        text: undefined,
      });
      expect([...pill.registrations.keys()]).toEqual([
        "role",
        "role-sandbox",
        "role-permission",
      ]);
      expect(pill.disposeCalls).toEqual([]);

      harness.setPick("role-strict");
      await invokePillAction(pill.registrations, "role-sandbox", harness.ctx);
      expect(harness.pickerTitles).toEqual(["Session role", "Sandbox profile"]);
      expect(calls).toEqual([undefined, "role-strict"]);

      harness.setPick("locked");
      await invokePillAction(
        pill.registrations,
        "role-permission",
        harness.ctx,
      );
      expect(harness.pickerTitles).toEqual([
        "Session role",
        "Sandbox profile",
        "Permission profile",
      ]);
      expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
      expect(Object.fromEntries(harness.statuses)).toEqual({
        role: "👤 project-helper",
        "role-sandbox": "🛡️ role-strict",
        "role-permission": "🔑 locked",
      });
    } finally {
      dispose();
    }
  });

  it("re-registers actions on the next session start and unregisters on shutdown", async () => {
    const pill = installPillApi();
    const harness = createHarness();
    await runSessionStart(harness);
    const firstActions = new Map(pill.registrations);

    await runSessionStart(harness, "resume");

    expect(pill.disposeCalls).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
    ]);
    expect(pill.registerCalls).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
      "role",
      "role-sandbox",
      "role-permission",
    ]);
    expect(pill.registrations.size).toBe(3);
    for (const [key, action] of pill.registrations)
      expect(action).not.toBe(firstActions.get(key));

    await runSessionShutdown(harness);

    expect(pill.registrations.size).toBe(0);
    expect(pill.disposeCalls).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
      "role",
      "role-sandbox",
      "role-permission",
    ]);

    await runSessionShutdown(harness);
    expect(pill.disposeCalls).toHaveLength(6);

    await runSessionStart(harness, "startup");
    expect(pill.registrations.size).toBe(3);
  });

  it("does not register pill actions outside the TUI mode", async () => {
    const pill = installPillApi();
    const harness = createHarness({ mode: "print" });

    await runSessionStart(harness);

    expect(pill.registerCalls).toEqual([]);
    expect(pill.registrations.size).toBe(0);
    expect(harness.statusUpdates).toEqual([]);
  });

  it("keeps status and commands working when the pill API is absent", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    delete (globalThis as Record<PropertyKey, unknown>)[PILL_API_SYMBOL];
    const harness = createHarness();
    await runSessionStart(harness);

    await harness.commands
      .get("permission-profile")
      ?.handler("locked", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });
  });

  it("keeps status and commands working when the pill API lookup throws", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    Object.defineProperty(globalThis, PILL_API_SYMBOL, {
      configurable: true,
      get() {
        throw new Error("pill api lookup failed");
      },
    });
    const harness = createHarness();
    await runSessionStart(harness);

    await harness.commands
      .get("permission-profile")
      ?.handler("locked", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });
  });

  it("isolates a failing registration and keeps status and commands working", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const pill = installPillApi({ registerThrowsFor: ["role-sandbox"] });
    const harness = createHarness();
    await runSessionStart(harness);

    expect(pill.registerCalls).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
    ]);
    expect([...pill.registrations.keys()]).toEqual(["role", "role-permission"]);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });

    await harness.commands
      .get("permission-profile")
      ?.handler("locked", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 locked",
    });
  });

  it("keeps status and commands working when every registration throws", async () => {
    useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
    const pill = installPillApi({ registerThrows: true });
    const harness = createHarness();
    await runSessionStart(harness);

    expect(pill.registerCalls).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
    ]);
    expect(pill.registrations.size).toBe(0);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });

    await harness.commands
      .get("permission-profile")
      ?.handler("locked", harness.ctx);

    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
  });

  it("keeps status and re-registration working when unregistering throws", async () => {
    const pill = installPillApi({ disposeThrows: true });
    const harness = createHarness();
    await runSessionStart(harness);
    expect(pill.registrations.size).toBe(3);

    await runSessionStart(harness, "resume");

    expect(pill.disposeCalls).toEqual([
      "role",
      "role-sandbox",
      "role-permission",
    ]);
    expect(pill.registerCalls).toHaveLength(6);
    expect(pill.registrations.size).toBe(3);
    expect(Object.fromEntries(harness.statuses)).toEqual({
      role: "👤 none",
      "role-sandbox": "🛡️ none",
      "role-permission": "🔑 none",
    });

    await runSessionShutdown(harness);
    expect(pill.disposeCalls).toHaveLength(6);
  });
});

it("follows session profile changes without writing back either channel", async () => {
  useAgentDir({ profiles: { locked: { permission: { write: "deny" } } } });
  const h = createHarness();
  const sessionId = "session-1";
  const sandbox = "pi-sandbox:profile-changed:v1";
  const permission = "pi-permission-system:profile-changed:v1";
  await runSessionStart(h);
  let profile: string | undefined = "opsx-explore";
  const setProfile = vi.fn(async () => ({ ok: false }));
  const dispose = registerSandboxService(sessionId, {
    getProfile: () => profile,
    setProfile,
    listProfiles: () => ["dev"],
    getPolicySnapshot: () => {
      throw Error("not used");
    },
  });
  try {
    h.pi.events.emit(sandbox, { sessionId });
    await vi.waitFor(() =>
      expect(h.statuses.get("role-sandbox")).toBe("🛡️ opsx-explore"),
    );
    await h.commands.get("permission-profile")?.handler("locked", h.ctx);
    expect(setProfile).not.toHaveBeenCalled();
    await h.commands.get("sandbox-profile")?.handler("dev", h.ctx);
    expect(h.statuses.get("role-sandbox")).toBe("🛡️ opsx-explore");
    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    profile = undefined;
    h.pi.events.emit(sandbox, { sessionId });
    await vi.waitFor(() =>
      expect(h.statuses.get("role-sandbox")).toBe("🛡️ none"),
    );
    h.pi.events.emit(permission, { sessionId, profile: "reviewer" });
    h.pi.events.emit(permission, { sessionId: "child", profile: "other" });
    expect(h.statuses.get("role-permission")).toBe("🔑 reviewer");
    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    await runSessionShutdown(h);
    h.pi.events.emit(permission, { sessionId, profile: undefined });
    expect(h.statuses.get("role-permission")).toBe("🔑 reviewer");
  } finally {
    dispose();
  }
});

it("prefers the permission manager reply over the host environment on startup and clear", async () => {
  process.env[PERMISSION_PROFILE_ENV] = "host";
  const h = createHarness();
  let profile: string | undefined = "pinned";
  h.pi.events.on("pi-permission-system:profile-request:v1", (request) => {
    expect(request).toEqual({ sessionId: "session-1" });
    h.pi.events.emit("pi-permission-system:profile-changed:v1", {
      sessionId: "session-1",
      profile,
    });
  });
  await runSessionStart(h);
  expect(h.statuses.get("role-permission")).toBe("🔑 pinned");
  profile = undefined;
  await runSessionStart(h, "resume");
  expect(h.statuses.get("role-permission")).toBe("🔑 none");
  expect(process.env[PERMISSION_PROFILE_ENV]).toBe("host");
});

it("keeps newer permission events while sandbox reads settle and ignores shutdown reads", async () => {
  const h = createHarness();
  await runSessionStart(h);
  const sessionId = "session-1";
  const notify = () =>
    h.pi.events.emit("pi-sandbox:profile-changed:v1", { sessionId });
  notify();
  h.pi.events.emit("pi-permission-system:profile-changed:v1", {
    sessionId,
    profile: "external",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(h.statuses.get("role-permission")).toBe("🔑 external");
  const count = h.statusUpdates.length;
  notify();
  await runSessionShutdown(h);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(h.statusUpdates.length).toBe(count);
});

it("reads silent permission changes at every picker, including an empty registry", async () => {
  useAgentDir({ profiles: {} });
  const h = createHarness();
  await runSessionStart(h);
  const dispose = registerSandboxService("session-1", {
    getProfile: () => "opsx-explore",
    listProfiles: () => ["opsx-explore"],
    setProfile: async () => {
      throw Error("unexpected write");
    },
    getPolicySnapshot: () => {
      throw Error();
    },
  });
  try {
    for (const command of ["role", "sandbox-profile", "permission-profile"]) {
      process.env[PERMISSION_PROFILE_ENV] = "project-" + command;
      await h.commands.get(command)?.handler("", h.ctx);
      const screen = h.pickerScreens.at(-1);
      expect(screen).toContain("perm project-" + command);
      if (command === "sandbox-profile")
        expect(screen).toContain("● opsx-explore");
      if (command === "permission-profile") {
        expect(screen).not.toContain("●");
        expect(screen?.match(/project-permission-profile/g)).toHaveLength(1);
      }
    }
    expect(h.appended).toEqual([]);
  } finally {
    dispose();
  }
});

it("integrates both providers through explore, permission changes and a delayed rollback", async () => {
  const agentDir = useAgentDir({
    profiles: { locked: { permission: { write: "deny" } } },
  });
  fs.writeFileSync(
    path.join(agentDir, "sandbox.json"),
    JSON.stringify({
      enabled: true,
      network: { disabled: true },
      profiles: {
        dev: { filesystem: { allowWrite: ["."] } },
        B: { filesystem: { allowWrite: [] } },
      },
    }),
  );
  // Load sibling workspace sources without adding runtime dependencies to Role.
  const sibling = (name: string) =>
    import(
      /* @vite-ignore */ path.resolve(import.meta.dirname, `../../${name}.ts`)
    );
  const sandbox = await sibling("pi-sandbox/index");
  const network = await sibling("pi-sandbox/src/fork-profile-network");
  const { registerProfileEvents } = await sibling(
    "pi-permission-system/src/fork-profile-events",
  );
  const { PermissionManager } = await sibling(
    "pi-permission-system/src/policy/permission-manager",
  );
  const options: HarnessOptions = {};
  const h = createHarness(options);
  const sessionId = "session-1";
  const permissions = registerProfileEvents(
    h.pi,
    new PermissionManager({ agentDir }),
  );
  const refresh = vi.spyOn(network, "applySandboxConfigChange");
  const pi = Object.assign({}, h.pi, {
    registerFlag() {},
    registerShortcut() {},
    registerTool() {},
    getFlag() {
      return false;
    },
  });
  sandbox.registerSandboxProfiles({
    "opsx-explore": { filesystem: { allowWrite: [] } },
  });
  sandbox.default(pi);
  try {
    await runSessionStart(h);
    permissions.start(h.ctx);
    await h.handlers.get("session_start")![1]!({}, h.ctx);
    const svc = sandbox.getSandboxService(sessionId);
    expect((await svc.setProfile("dev")).ok).toBe(true);
    const previous = svc.getProfile();
    expect(previous).toBe("dev");
    expect((await svc.setProfile("opsx-explore")).ok).toBe(true);
    await vi.waitFor(() =>
      expect(h.statuses.get("role-sandbox")).toBe("🛡️ opsx-explore"),
    );
    const picker = () => h.commands.get("sandbox-profile")!.handler("", h.ctx);
    await picker();
    expect(h.pickerScreens.at(-1)).toContain("● opsx-explore");
    await h.commands.get("permission-profile")!.handler("locked", h.ctx);
    expect(h.statuses.get("role-permission")).toBe("🔑 locked");
    expect(svc.getProfile()).toBe("opsx-explore");
    expect(refresh).toHaveBeenCalledTimes(2);
    await svc.setProfile(previous);
    await vi.waitFor(() =>
      expect(h.statuses.get("role-sandbox")).toBe("🛡️ dev"),
    );
    let fail!: () => void;
    const pending = new Promise<void>((_, reject) => {
      fail = () => reject(Error("test rollback"));
    });
    refresh.mockImplementationOnce(() => pending);
    const switching = svc.setProfile("B");
    expect(svc.getProfile()).toBe("B");
    let close!: () => void;
    options.holdPicker = new Promise((resolve) => {
      close = () => resolve(undefined);
    });
    const open = picker();
    await vi.waitFor(() => expect(h.pickerScreens.at(-1)).toContain("● B"));
    fail();
    expect((await switching).ok).toBe(false);
    await vi.waitFor(() => {
      expect(h.statuses.get("role-sandbox")).toBe("🛡️ dev");
      expect(h.pickerScreens.at(-1)).toContain("sandbox dev");
      expect(h.pickerScreens.at(-1)).toContain("● dev");
    });
    expect(svc.getProfile()).toBe("dev");
    expect(svc.getPolicySnapshot().filesystemEnforced).toBe(false);
    expect(h.appended).toEqual([]);
    close();
    await open;
  } finally {
    permissions.stop();
    refresh.mockRestore();
    for (const shutdown of h.handlers.get("session_shutdown")!)
      await shutdown({}, h.ctx);
  }
}, 20000);

it("applies both discovered declarations, hides matches and restores overrides independently", async () => {
  const cwd = tempRoot("declared-role-");
  useAgentDir({ profiles: { other: {}, locked: {} } });
  writeProjectAgent(cwd, "worker");
  const file = path.join(cwd, ".pi", "agents", "worker.md");
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, "utf8")
      .replace(
        "name: worker",
        "name: worker\nsandbox: dev\npermission-profile: locked",
      ),
  );
  let name: string | undefined;
  const writes: (string | undefined)[] = [];
  const dispose = registerSandboxService("session-1", {
    getProfile: () => name,
    listProfiles: () => ["dev", "opsx-explore"],
    setProfile: async (value) => {
      name = value;
      writes.push(value);
      return { ok: true };
    },
    getPolicySnapshot: () => {
      throw Error();
    },
  });
  const h = createHarness({ cwd, trusted: true });
  const run = (k: string, v: string) => h.commands.get(k)!.handler(v, h.ctx);
  try {
    await runSessionStart(h);
    await run("permission-profile", "other");
    await run("sandbox-profile", "opsx-explore");
    await run("role", "worker");
    expect(name).toBe("dev");
    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(Object.fromEntries(h.statuses)).toEqual({ role: "👤 worker" });
    for (const value of ["opsx-explore", "dev"]) {
      name = value;
      h.pi.events.emit("pi-sandbox:profile-changed:v1", {
        sessionId: "session-1",
      });
      await vi.waitFor(() =>
        expect(h.statuses.get("role-sandbox")).toBe(
          value === "dev" ? undefined : "🛡️ opsx-explore",
        ),
      );
    }
    await run("sandbox-profile", "opsx-explore");
    await run("permission-profile", "other");
    await run("sandbox-profile", "none");
    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("other");
    await run("permission-profile", "none");
    expect(writes).toEqual(["opsx-explore", "dev", "opsx-explore", "dev"]);
    expect(h.appended).toHaveLength(1);
    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(Object.fromEntries(h.statuses)).toEqual({ role: "👤 worker" });
  } finally {
    dispose();
  }
});

it("discards pending writes and picker confirmations after a new session starts", async () => {
  useAgentDir({ profiles: { locked: {} } });
  let finish!: () => void, choose!: (name: string) => void;
  const pending = new Promise<void>((r) => {
    finish = r;
  });
  const setProfile = vi.fn(async () => {
    await pending;
    return { ok: true };
  });
  const dispose = registerSandboxService("session-1", {
    setProfile,
    getProfile: () => undefined,
    listProfiles: () => ["dev"],
    getPolicySnapshot: () => {
      throw Error();
    },
  });
  const h = createHarness();
  try {
    await runSessionStart(h);
    const write = h.commands.get("sandbox-profile")!.handler("dev", h.ctx);
    await vi.waitFor(() => expect(setProfile).toHaveBeenCalled());
    const picker = h.commands.get("permission-profile")!;
    const ctx = {
      ...h.ctx,
      ui: {
        ...h.ctx.ui,
        custom: () =>
          new Promise<string>((r) => {
            choose = r;
          }),
      },
    } as unknown as ExtensionContext;
    const opened = picker.handler("", ctx);
    await vi.waitFor(() => expect(choose).toBeDefined());
    const next = {
      ...h.ctx,
      sessionManager: { ...h.ctx.sessionManager, getSessionId: () => "second" },
    };
    await h.handlers.get("session_start")![0]!({}, next);
    const count = h.statusUpdates.length;
    choose("locked");
    finish();
    await Promise.all([opened, write]);
    expect(h.statusUpdates).toHaveLength(count);
    expect(process.env[PERMISSION_PROFILE_ENV]).toBeUndefined();
  } finally {
    dispose();
  }
});

it("reports a broken sandbox registry before writing", async () => {
  const setProfile = vi.fn(async () => ({ ok: true }));
  const dispose = registerSandboxService("session-1", {
    getProfile: () => undefined,
    setProfile,
    listProfiles: () => {
      throw Error("unavailable");
    },
    getPolicySnapshot: () => {
      throw Error();
    },
  });
  try {
    const h = createHarness();
    await runSessionStart(h);
    await h.commands.get("sandbox-profile")!.handler("none", h.ctx);
    expect(setProfile).not.toHaveBeenCalled();
    expect(h.notified[0]?.message).toContain("unavailable");
  } finally {
    dispose();
  }
});

it("isolates a detached picker redraw from profile commands", async () => {
  useAgentDir({ profiles: { locked: {} } });
  const h = createHarness();
  await runSessionStart(h);
  const requestRender = vi.fn(() => {
    throw Error("detached");
  });
  let close!: () => void;
  const ctx = {
    ...h.ctx,
    ui: {
      ...h.ctx.ui,
      custom: (factory: Function) =>
        new Promise<undefined>((resolve) => {
          close = () => resolve(undefined);
          factory({ requestRender }, {}, {}, close);
        }),
    },
  } as unknown as ExtensionContext;
  const handler = h.commands.get("permission-profile")!.handler;
  const opened = handler("", ctx);
  await vi.waitFor(() => expect(close).toBeDefined());
  await handler("locked", h.ctx);
  expect(requestRender).toHaveBeenCalled();
  expect(h.statuses.get("role-permission")).toBe("🔑 locked");
  close();
  await opened;
});

it("shows the shared summary and current none even with no selectable names", async () => {
  useAgentDir({ profiles: {} });
  const h = createHarness();
  let name: string | undefined = "opsx-explore";
  const setProfile = vi.fn(async () => ({ ok: true }));
  const dispose = registerSandboxService("session-1", {
    getProfile: () => name,
    listProfiles: () => [],
    setProfile,
    getPolicySnapshot: () => {
      throw Error();
    },
  });
  try {
    await runSessionStart(h);
    await h.commands.get("permission-profile")!.handler("", h.ctx);
    expect(h.pickerScreens.at(-1)).toContain("sandbox opsx-explore");
    expect(h.pickerScreens.at(-1)).toContain("● none");
    name = undefined;
    process.env[PERMISSION_PROFILE_ENV] = "locked";
    await h.commands.get("sandbox-profile")!.handler("", h.ctx);
    expect(h.pickerScreens.at(-1)).toContain("perm locked");
    expect(h.pickerScreens.at(-1)).toContain("● none");
    expect(h.appended).toEqual([]);
    expect(process.env[PERMISSION_PROFILE_ENV]).toBe("locked");
    expect(setProfile).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it("reports permission registry I/O failures without presenting a clear action", async () => {
  const file = path.join(
    useAgentDir({}),
    "extensions",
    "pi-permission-system",
    "config.json",
  );
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  process.env[PERMISSION_PROFILE_ENV] = "external";
  const h = createHarness();
  await runSessionStart(h);
  for (const args of ["", "none"])
    await h.commands.get("permission-profile")!.handler(args, h.ctx);
  expect(h.notified).toHaveLength(2);
  expect(h.notified[0]?.message).toContain("Could not read");
  expect(h.pickerScreens).toEqual([]);
  expect(h.appended).toEqual([]);
  expect(process.env[PERMISSION_PROFILE_ENV]).toBe("external");
});
