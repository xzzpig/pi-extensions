import { it, expect } from "vitest";
import { subagentRequest } from "../src/subagents-v1.js";
import { Bus } from "./bus.js";
const ops = {
  consumer: "opsx",
  method: "status",
  params: {},
  timeoutMs: 100,
} as const;
const request = "subagents:rpc:v1:request",
  prefix = "subagents:rpc:v1:reply:";
it("共享总线逆序", async () => {
  const b = new Bus(),
    requests: { requestId: string }[] = [];
  const stop = b.on(request, (x) => requests.push(x as { requestId: string }));
  const a = subagentRequest(b, ops),
    z = subagentRequest(b, {
      consumer: "starline",
      method: "status",
      timeoutMs: 100,
    });
  stop();
  const [x, y] = requests;
  expect(x.requestId).not.toBe(y.requestId);
  const base = { method: "status", params: {}, version: 1 };
  expect(x).toEqual({
    ...base,
    requestId: x.requestId,
    source: { extension: "pi-openspec-x" },
  });
  expect(y).toEqual({ ...base, requestId: y.requestId });
  for (const r of requests)
    for (const patch of [
      { version: 2 },
      { requestId: "bad" },
      { method: "stop" },
    ])
      b.emit(prefix + r.requestId, { ...r, ...patch });
  const reply = {
    version: 1,
    requestId: y.requestId,
    success: true,
    data: { z: 2 },
  };
  b.emit(prefix + y.requestId, reply);
  b.emit(prefix + x.requestId, { ...reply, requestId: x.requestId });
  b.emit(prefix + x.requestId, { ...x, success: true, data: { a: 1 } });
  expect(await Promise.all([a, z])).toEqual([{ a: 1 }, reply]);
  expect(b.events.eventNames()).toEqual([]);
});
it("错误与畸形结果", async () => {
  for (const patch of [
    { success: false, error: { message: "bad" } },
    { success: true, data: [] },
  ]) {
    const b = new Bus();
    b.on(request, (v) => {
      const r = v as { requestId: string };
      b.emit(prefix + r.requestId, { ...r, ...patch });
    });
    await expect(subagentRequest(b, ops)).rejects.toThrow(
      patch.success ? "valid result" : "bad",
    );
  }
});
