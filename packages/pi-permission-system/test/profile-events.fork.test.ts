import { PermissionSession } from "#src/session/permission-session";
import {
  createEventBus,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createInMemoryManager } from "#test/helpers/manager-harness";
import { registerProfileEvents } from "#src/fork-profile-events";

it("reports agent, pinned and live selections only for the current session", () => {
  const events = createEventBus();
  const received = vi.fn();
  events.on("pi-permission-system:profile-changed:v1", received);
  const manager = createInMemoryManager([
    {
      name: "agent",
      agentName: "worker",
      floorsWhenInvalid: true,
      config: { profileName: "dev" },
    },
  ]);
  const bridge = registerProfileEvents({ events }, manager);
  const request = "pi-permission-system:profile-request:v1";
  const sessionId = "host";
  try {
    vi.stubEnv("PI_SUBAGENT_PERMISSION_PROFILE", undefined);
    bridge.start({
      mode: "tui",
      sessionManager: {
        getSessionId: () => sessionId,
        getEntries: () => [
          {
            type: "custom",
            customType: "active_agent",
            data: { name: "worker" },
          },
        ],
      },
    } as unknown as ExtensionContext);
    expect(received).toHaveBeenLastCalledWith({ sessionId, profile: "dev" });
    vi.stubEnv("PI_SUBAGENT_PERMISSION_PROFILE", "reviewer");
    manager.freezeEnvProfileSelection();
    vi.stubEnv("PI_SUBAGENT_PERMISSION_PROFILE", "another");
    events.emit(request, { sessionId: "child" });
    expect(received).toHaveBeenCalledTimes(1);
    events.emit(request, { sessionId });
    expect(received).toHaveBeenLastCalledWith({
      sessionId,
      profile: "reviewer",
    });
    manager.clearEnvProfileSelection();
    bridge.refresh();
    expect(received).toHaveBeenLastCalledWith({
      sessionId,
      profile: "another",
    });
    bridge.stop();
    events.emit(request, { sessionId });
    expect(received).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps a pinned empty environment selection distinct from live env", () => {
  const manager = createInMemoryManager([]);
  try {
    vi.stubEnv("PI_SUBAGENT_PERMISSION_PROFILE", undefined);
    manager.freezeEnvProfileSelection();
    vi.stubEnv("PI_SUBAGENT_PERMISSION_PROFILE", "later");
    expect(manager.getSelectedProfile()).toBeUndefined();
    manager.clearEnvProfileSelection();
    expect(manager.getSelectedProfile()).toBe("later");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([true, false])(
  "tracks cached and prompt agents on resume (permissions first: %s)",
  (first) => {
    vi.stubEnv("PI_SUBAGENT_PERMISSION_PROFILE", undefined);
    const session = Object.create(
      PermissionSession.prototype,
    ) as PermissionSession;
    const manager = createInMemoryManager(
      ["worker", "next"].map((agentName) => ({
        name: "agent" as const,
        agentName,
        floorsWhenInvalid: true,
        config: { profileName: agentName === "worker" ? "locked" : "review" },
      })),
    );
    const events = createEventBus();
    const received = vi.fn();
    events.on("pi-permission-system:profile-changed:v1", received);
    const bridge = registerProfileEvents({ events }, manager, session);
    const entry = (name: string | null) => ({
      type: "custom",
      customType: "active_agent",
      data: { name },
    });
    const entries = [entry("worker")];
    const sessionId = "restored";
    const ctx = {
      mode: "tui",
      sessionManager: {
        getSessionId: () => sessionId,
        getEntries: () => entries,
      },
    } as unknown as ExtensionContext;
    try {
      if (!first) entries.push(entry(null));
      session.resolveAgentName(ctx);
      bridge.start(ctx);
      if (first) entries.push(entry(null));
      const query = () =>
        events.emit("pi-permission-system:profile-request:v1", { sessionId });
      query();
      expect(received.mock.calls.at(-1)?.[0]).toStrictEqual({
        sessionId,
        profile: first ? "locked" : undefined,
      });
      session.resolveAgentName(ctx, '<active_agent name="next">');
      bridge.refresh();
      expect(received).toHaveBeenLastCalledWith({
        sessionId,
        profile: "review",
      });
      query();
      expect(received).toHaveBeenLastCalledWith({
        sessionId,
        profile: "review",
      });
      expect(session.lastKnownActiveAgentName).toBe("next");
      expect(entries).toEqual([entry("worker"), entry(null)]);
    } finally {
      bridge.stop();
      vi.unstubAllEnvs();
    }
  },
);

it("does not announce or answer empty session IDs", () => {
  const events = createEventBus();
  const received = vi.fn();
  events.on("pi-permission-system:profile-changed:v1", received);
  const bridge = registerProfileEvents({ events }, createInMemoryManager([]));
  bridge.start({
    mode: "tui",
    sessionManager: { getSessionId: () => "", getEntries: () => [] },
  } as unknown as ExtensionContext);
  events.emit("pi-permission-system:profile-request:v1", { sessionId: "" });
  bridge.stop();
  expect(received).not.toHaveBeenCalled();
});
