import { getEventListeners } from "node:events";
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { requestEvent } from "../src/events.js";
import { Bus } from "./bus.js";
const bus = new Bus(),
  signal = () => new AbortController();
let ctrl = signal();
beforeEach(() => {
  vi.useFakeTimers();
  ctrl = signal();
});
afterEach(() => {
  expect(bus.events.listenerCount("r")).toBe(0);
  expect(getEventListeners(ctrl.signal, "abort")).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  bus.events.removeAllListeners();
});
const call = (id = 1, decode = (x: unknown) => x) =>
  requestEvent(bus, {
    request: "q",
    response: "r",
    payload: id,
    timeoutMs: 10,
    signal: ctrl.signal,
    match: (x) => x === id,
    decode,
  });
it("同步回复优先", async () => {
  bus.on("q", (x) => {
    bus.emit("r", x);
    ctrl.abort();
    throw Error("late");
  });
  expect(await call()).toBe(1);
});
it("逆序与重复", async () => {
  const a = call(),
    b = call(2);
  for (const x of [3, 2, 2, 1]) bus.emit("r", x);
  expect(await Promise.all([a, b])).toEqual([1, 2]);
});
it("异常", async () => {
  const bad = () => {
    throw Error("bad");
  };
  const a = call(1, bad);
  bus.emit("r", 1);
  await expect(a).rejects.toThrow("bad");
  bus.on("q", bad);
  await expect(call()).rejects.toThrow("bad");
});
it("取消", async () => {
  const send = vi.fn();
  bus.on("q", send);
  const a = call();
  ctrl.abort();
  bus.emit("r", 1);
  for (const p of [a, call()])
    await expect(p).rejects.toMatchObject({ code: "ABORTED" });
  expect(send).toHaveBeenCalledTimes(1);
});
it("迟到", async () => {
  const p = call();
  vi.advanceTimersByTime(10);
  bus.emit("r", 1);
  await expect(p).rejects.toMatchObject({ code: "TIMEOUT" });
});
it("首个匹配先于解码时的重入回复", async () => {
  const decode = vi.fn((value: unknown) => {
    if (value === 1) bus.emit("r", 2);
    return value;
  });
  const result = requestEvent(bus, {
    request: "q",
    response: "r",
    payload: null,
    timeoutMs: 10,
    match: () => true,
    decode,
  });
  bus.emit("r", 1);
  expect(await result).toBe(1);
  expect(decode).toHaveBeenCalledOnce();
});
it("退订抛错不吞掉成功或失败", async () => {
  const broken = {
    on(name: string, fn: (x: unknown) => void) {
      const off = bus.on(name, fn);
      return () => {
        off();
        throw Error("off");
      };
    },
    emit() {
      bus.emit("r", 1);
    },
  };
  const options = {
    request: "q",
    response: "r",
    payload: null,
    timeoutMs: 10,
    match: () => true,
  };
  expect(await requestEvent(broken, { ...options, decode: (x) => x })).toBe(1);
  await expect(
    requestEvent(broken, {
      ...options,
      decode: () => {
        throw Error("decode");
      },
    }),
  ).rejects.toThrow("decode");
});
