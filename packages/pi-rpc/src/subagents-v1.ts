import { randomUUID } from "node:crypto";
import {
  requestEvent,
  RpcError,
  type EventBus,
  type WaitOptions,
} from "./events.ts";
import { isRecord } from "./subscriptions.ts";
type Call = (
  | {
      consumer: "opsx";
      method: "ping" | "status" | "stop";
      params: Readonly<Record<string, string>>;
    }
  | { consumer: "starline"; method: "status" }
) &
  WaitOptions;
export function subagentRequest(
  bus: EventBus,
  call: Call,
): Promise<Record<string, unknown>> {
  const requestId = randomUUID(),
    { method } = call;
  const opsx = call.consumer === "opsx";
  return requestEvent(bus, {
    timeoutMs: call.timeoutMs,
    signal: call.signal,
    request: "subagents:rpc:v1:request",
    response: `subagents:rpc:v1:reply:${requestId}`,
    payload: {
      version: 1,
      requestId,
      method,
      ...(opsx
        ? { params: call.params, source: { extension: "pi-openspec-x" } }
        : { params: {} }),
    },
    match: (r) =>
      isRecord(r) &&
      r.version === 1 &&
      r.requestId === requestId &&
      (r.method === method || (!opsx && r.method === undefined)),
    decode: (r) => {
      if (isRecord(r)) {
        if (r.success === true && isRecord(r.data)) return opsx ? r.data : r;
        if (isRecord(r.error) && typeof r.error.message === "string")
          throw new RpcError("REMOTE", r.error.message);
      }
      throw new RpcError(
        "PROTOCOL",
        `Subagents ${method} did not return a valid result.`,
      );
    },
  }).catch((e) => {
    if (e instanceof RpcError && e.code === "TIMEOUT")
      throw new RpcError(
        "TIMEOUT",
        `Subagents ${method} did not reply in time.`,
      );
    throw e;
  });
}
