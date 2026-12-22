import { EventEmitter } from "node:events";
import { expect, test, vi } from "vitest";
import { cancelSubagentRequest } from "../src/cancel-subagent-rpc.ts";

function fixture() {
  const bus = new EventEmitter();
  return {
    bus,
    events: {
      on(channel: string, handler: (event: unknown) => void) {
        bus.on(channel, handler);
        return () => {
          bus.off(channel, handler);
        };
      },
      emit(channel: string, event: unknown) {
        bus.emit(channel, event);
      },
    },
  };
}

const requestChannel = "subagents:rpc:v1:request";
const replyPrefix = "subagents:rpc:v1:reply:";

test("reads only a matching version, method and request reply", async () => {
  const { bus, events } = fixture();
  let replyChannel: string | undefined;
  bus.on(requestChannel, ({ requestId, method, params, source }) => {
    expect(source).toEqual({ extension: "pi-openspec-x" });
    expect(method).toBe("status");
    expect(params).toEqual({ id: "native-1" });
    replyChannel = replyPrefix + requestId;
    bus.emit(replyChannel, {
      version: 2,
      requestId,
      method,
      success: true,
      data: {},
    });
    bus.emit(replyChannel, {
      version: 1,
      requestId,
      method: "stop",
      success: true,
      data: {},
    });
    bus.emit(replyChannel, {
      version: 1,
      requestId: "foreign",
      method,
      success: true,
      data: {},
    });
    bus.emit(replyChannel, {
      version: 1,
      requestId,
      method,
      success: true,
      data: { details: { runId: "native-1" } },
    });
  });
  await expect(
    cancelSubagentRequest(events, "status", { id: "native-1" }),
  ).resolves.toEqual({ details: { runId: "native-1" } });
  expect(bus.listenerCount(replyChannel!)).toBe(0);
});

test("cleans reply listeners on native refusal and timeout", async () => {
  const { bus, events } = fixture();
  bus.once(requestChannel, ({ requestId, method }) => {
    bus.emit(replyPrefix + requestId, {
      version: 1,
      requestId,
      method,
      success: false,
      error: { message: "Run not found in the active session." },
    });
  });
  await expect(
    cancelSubagentRequest(events, "stop", { id: "gone" }),
  ).rejects.toThrow("not found");
  await expect(cancelSubagentRequest(events, "ping", {}, 10)).rejects.toThrow(
    "did not reply",
  );
  expect(
    bus.eventNames().filter((name) => String(name).startsWith(replyPrefix)),
  ).toEqual([]);
});

test("默认等待两秒", async () => {
  vi.useFakeTimers();
  try {
    const { events, bus } = fixture();
    const result = cancelSubagentRequest(events, "ping");
    vi.advanceTimersByTime(1999);
    expect(bus.eventNames()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await expect(result).rejects.toThrow("did not reply");
  } finally {
    vi.useRealTimers();
  }
});
