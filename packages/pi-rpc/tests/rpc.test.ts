import { it, expect, vi } from "vitest";
import { defineRpc } from "../src/index.js";
import { Bus } from "./bus.js";
const number = (v: unknown): v is number => typeof v === "number";
const rpc = defineRpc("test", 1, { inc: { params: number, result: number } });
const opts = { timeoutMs: 500 };
it("两端与错误", async () => {
  const b = new Bus(),
    client = rpc.client(b),
    inc = vi.fn((n: number) => {
      if (n === 1) throw Error("sync");
      if (n === 2) return Promise.reject(Error("async"));
      if (n === 3) return "bad" as unknown as number;
      return n + 1;
    });
  const stop = rpc.serve(b, { inc });
  b.emit("test:rpc:v1:request", { method: "inc", version: 1, params: 1 });
  // @ts-expect-error 参数类型错误
  await expect(client.call("inc", "bad", opts)).rejects.toThrow("参数无效");
  // @ts-expect-error 未定义的方法
  await expect(client.call("missing", 1, opts)).rejects.toThrow("未知方法");
  expect(inc).not.toHaveBeenCalled();
  expect(await client.call("inc", 0, opts)).toBe(1);
  for (const [i, msg] of ["sync", "async", "返回值无效"].entries())
    await expect(client.call("inc", i + 1, opts)).rejects.toThrow(msg);
  stop();
  expect(b.events.eventNames()).toEqual([]);
  // @ts-expect-error 返回值错误
  rpc.serve(b, { inc: () => false })();
});
it("匹配但结果无效", async () => {
  const b = new Bus();
  b.on("test:rpc:v1:request", (raw) => {
    const r = raw as { requestId: string };
    b.emit("test:rpc:v1:reply:" + r.requestId, {
      ...r,
      success: true,
      data: "bad",
    });
  });
  await expect(rpc.client(b).call("inc", 0, opts)).rejects.toMatchObject({
    code: "PROTOCOL",
  });
});

it("拒绝原因无法转为字符串时仍收到关联的远端错误", async () => {
  const bus = new Bus();
  const stop = rpc.serve(bus, {
    inc: () => Promise.reject(Object.create(null)),
  });
  await expect(rpc.client(bus).call("inc", 1, opts)).rejects.toMatchObject({
    code: "REMOTE",
    message: "RPC 处理失败",
  });
  stop();
  expect(bus.events.eventNames()).toEqual([]);
});
