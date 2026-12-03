import { spawn, type ChildProcess } from "node:child_process";

export const DEFAULT_CLI_TIMEOUT_MS = 30_000;
export const MAX_CLI_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 1_000;

export interface CliProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
}

export interface CliProcessResult {
  stdout: string;
  stderr: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

type Termination = "aborted" | "timeout" | "output-limit";

export class CliProcessTerminatedError extends Error {
  constructor(
    readonly reason: Termination,
    message: string,
  ) {
    super(message);
    this.name = "CliProcessTerminatedError";
  }
}

function signalProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  // On POSIX the CLI owns a new group, so its shell wrappers and helpers do
  // not keep our stdout/stderr pipes alive after the root has exited.
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      // If group signaling is unavailable, still try to stop the owned child.
    }
  }
  child.kill(signal);
}

function boundedPositive(value: number | undefined, fallback: number): number {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < 1 || n > 0x7fffffff)
    throw new RangeError("CLI process bounds must be positive integers.");
  return n;
}

/** Spawn without a shell, retain at most one bounded combined output, and
 * settle only after the child and its stdio have closed. */
export async function runCliProcess(
  file: string,
  args: readonly string[],
  options: CliProcessOptions,
): Promise<CliProcessResult> {
  const { cwd, env, signal } = options;
  const timeoutMs = boundedPositive(options.timeoutMs, DEFAULT_CLI_TIMEOUT_MS);
  const maxBytes = boundedPositive(
    options.maxOutputBytes,
    MAX_CLI_OUTPUT_BYTES,
  );
  const killGrace = boundedPositive(options.killGraceMs, DEFAULT_KILL_GRACE_MS);
  const abortError = () =>
    new CliProcessTerminatedError("aborted", "OpenSpec query was cancelled.");
  if (signal?.aborted) throw abortError();

  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    let bytes = 0,
      spawnError: Error | undefined;
    let stopped: CliProcessTerminatedError | undefined;
    let escalation: NodeJS.Timeout | undefined;

    const terminate = (reason: CliProcessTerminatedError) => {
      if (stopped) return;
      stopped = reason;
      signalProcess(child, "SIGTERM");
      escalation = setTimeout(() => signalProcess(child, "SIGKILL"), killGrace);
    };
    const onAbort = () => terminate(abortError());
    const read = (target: Buffer[]) => (chunk: Buffer) => {
      if (stopped) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        terminate(
          new CliProcessTerminatedError(
            "output-limit",
            `OpenSpec output exceeded ${maxBytes} bytes.`,
          ),
        );
      } else target.push(chunk);
    };
    const onStdout = read(stdout),
      onStderr = read(stderr);
    const onError = (error: Error) => {
      spawnError = error;
    };
    const timeout = setTimeout(
      () =>
        terminate(
          new CliProcessTerminatedError(
            "timeout",
            `OpenSpec query exceeded ${timeoutMs} ms.`,
          ),
        ),
      timeoutMs,
    );
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.on("error", onError);
    child.once("close", (status, exitSignal) => {
      clearTimeout(timeout);
      clearTimeout(escalation);
      signal?.removeEventListener("abort", onAbort);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("error", onError);
      if (stopped) {
        reject(stopped);
        return;
      }
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        status,
        signal: exitSignal,
        ...(spawnError ? { error: spawnError } : {}),
      });
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
