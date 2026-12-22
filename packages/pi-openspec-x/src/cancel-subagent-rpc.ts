import { subagentRequest } from "@xzzpig/pi-rpc/subagents-v1";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Bus = Pick<ExtensionAPI["events"], "emit" | "on">;
type Method = "ping" | "status" | "stop";

/** A reply is scoped to this request, not proof that a stopped run has exited. */
export function cancelSubagentRequest(
  events: Bus,
  method: Method,
  params: Readonly<Record<string, string>> = {},
  timeoutMs = 2_000,
): Promise<Record<string, unknown>> {
  return subagentRequest(events, {
    consumer: "opsx",
    method,
    params,
    timeoutMs,
  });
}
