import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const REQUEST = "subagents:rpc:v1:request";
const REPLY = "subagents:rpc:v1:reply:";

type Bus = Pick<ExtensionAPI["events"], "emit" | "on">;
type Method = "ping" | "status" | "stop";

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A reply is scoped to this request, not proof that a stopped run has exited. */
export function cancelSubagentRequest(
  events: Bus,
  method: Method,
  params: Readonly<Record<string, string>> = {},
  timeoutMs = 2_000,
): Promise<Record<string, unknown>> {
  const requestId = randomUUID();
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    unsubscribe = events.on(`${REPLY}${requestId}`, (raw) => {
      const reply = object(raw);
      if (
        reply?.version !== 1 ||
        reply.requestId !== requestId ||
        reply.method !== method
      )
        return;
      const data = object(reply.data);
      if (reply.success === true && data) resolve(data);
      else {
        const reason = object(reply.error)?.message;
        reject(
          new Error(
            typeof reason === "string"
              ? reason
              : `Subagents ${method} did not return a valid result.`,
          ),
        );
      }
    });
    timer = setTimeout(
      () => reject(new Error(`Subagents ${method} did not reply in time.`)),
      timeoutMs,
    );
    events.emit(REQUEST, {
      version: 1,
      requestId,
      method,
      params,
      source: { extension: "pi-openspec-x" },
    });
  }).finally(() => {
    clearTimeout(timer);
    unsubscribe?.();
  });
}
