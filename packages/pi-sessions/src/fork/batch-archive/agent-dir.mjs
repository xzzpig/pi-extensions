import { workerData } from "node:worker_threads";

/** Minimal host peer stand-in: only the agent directory is available in the worker. */
export function getAgentDir() {
  const agentDir = workerData?.agentDir;
  if (typeof agentDir !== "string" || agentDir === "") {
    throw new Error("Batch worker agent directory is unavailable");
  }
  return agentDir;
}
