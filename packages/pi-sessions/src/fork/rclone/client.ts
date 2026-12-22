import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";

/** Global flags applied to every invocation so rclone never prompts. */
export const RCLONE_NONINTERACTIVE_FLAGS = [
  "--ask-password=false",
  "--interactive=false",
] as const;

/** Only these generic operations are allowed; sync/purge are intentionally absent. */
export const RCLONE_ALLOWED_COMMANDS = [
  "lsjson",
  "copyto",
  "copy",
  "cat",
  "deletefile",
] as const;

export type RcloneCommand = (typeof RCLONE_ALLOWED_COMMANDS)[number];

export type RcloneErrorKind =
  | "missing-cli"
  | "authentication"
  | "not-found"
  | "target-missing"
  | "timeout"
  | "cancelled"
  | "invalid-command"
  | "protocol"
  | "command-failed";

export interface RcloneErrorDetails {
  command?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string;
  cause?: unknown;
}

export class RcloneError extends Error {
  readonly kind: RcloneErrorKind;
  readonly command?: string;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly stderr?: string;

  constructor(
    kind: RcloneErrorKind,
    message: string,
    details: RcloneErrorDetails = {},
  ) {
    super(
      message,
      details.cause === undefined ? undefined : { cause: details.cause },
    );
    this.name = "RcloneError";
    this.kind = kind;
    this.command = details.command;
    this.exitCode = details.exitCode;
    this.signal = details.signal;
    this.stderr = details.stderr;
  }
}

export interface RcloneClientOptions {
  /** Binary name or path; defaults to `rclone`. */
  command?: string;
  env?: NodeJS.ProcessEnv;
  /** Default per-command timeout in milliseconds; 0 disables it. */
  timeoutMs?: number;
  /** Grace between SIGTERM and SIGKILL when cancelling or timing out. */
  killGraceMs?: number;
  cwd?: string;
}

export interface RcloneRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RcloneLsjsonOptions extends RcloneRunOptions {
  recursive?: boolean;
  filesOnly?: boolean;
  dirsOnly?: boolean;
  noMimeType?: boolean;
}

export interface RcloneLsjsonEntry {
  Path?: string;
  Name?: string;
  Size?: number;
  MimeType?: string;
  ModTime?: string;
  IsDir?: boolean;
  ID?: string;
  Hashes?: Record<string, string>;
  [key: string]: unknown;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_KILL_GRACE_MS = 1_000;
const ERROR_DETAIL_LIMIT = 2_000;
const SENSITIVE_ENV_KEY =
  /(?:^|_)(?:PASS|PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIAL|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH)(?:_|$)/i;

function truncateDetail(text: string): string {
  return text.length > ERROR_DETAIL_LIMIT
    ? `${text.slice(0, ERROR_DETAIL_LIMIT)}…`
    : text;
}

function collectSecrets(env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value !== "string" ||
      value.length < 4 ||
      !SENSITIVE_ENV_KEY.test(key)
    )
      continue;
    if (/^(?:true|false|yes|no|none|null|undefined)$/i.test(value)) continue;
    values.push(value);
  }
  return values;
}

/** Redact credential-like text from rclone diagnostics before surfacing errors. */
export function redactRcloneText(
  input: string,
  secrets: readonly string[] = [],
): string {
  let text = input.replace(/\p{Cc}\[[0-9;]*m/gu, "");
  for (const secret of [...new Set(secrets.filter((s) => s.length >= 4))].sort(
    (a, b) => b.length - a.length,
  ))
    text = text.split(secret).join("***");
  text = text
    .replace(
      /\b(Authorization\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?[^\s,;]+/gi,
      "$1***",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 ***")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, "$1***@")
    .replace(
      /((?:"|')?\b(?:password|passwd|pass|secret|token|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|auth|credential|signature|sig|config[_-]?pass|config[_-]?password)\b(?:"|')?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      "$1***",
    )
    .replace(
      /([?&](?:token|password|passwd|pass|secret|key|sig|signature|auth|credential|access_token|client_secret)=)([^&\s"']+)/gi,
      "$1***",
    )
    .replace(
      /(--(?:password|passwd|pass|client-secret|client_secret|token|auth|secret)(?:=|\s+))([^\s"']+)/gi,
      "$1***",
    )
    .replace(
      /\b(RCLONE_[A-Z0-9_]*(?:PASS|PASSWORD|PASSWD|SECRET|TOKEN|KEY|AUTH|CREDENTIAL)[A-Z0-9_]*=)(\S+)/g,
      "$1***",
    );
  return text.replace(/\s+/g, " ").trim();
}

function classifyFailure(
  exitCode: number | null,
  stderr: string,
): RcloneErrorKind {
  const lower = stderr.toLowerCase();
  if (
    exitCode === 127 ||
    /(?:command not found|executable file not found|not found in path)/i.test(
      lower,
    )
  )
    return "missing-cli";
  if (
    /(?:unauthori[sz]ed|authentication|auth failed|\b401\b|\b403\b|forbidden|access denied|invalid credentials|wrong password|login failed|failed to decrypt|could not decrypt|no such remote|didn't find section in config|remote.*not found|token expired|invalid_grant|config\s+(?:password|pass))/i.test(
      lower,
    )
  )
    return "authentication";
  // rclone's documented exit codes 3 and 4 mean directory/file not found.
  // Text such as "host not found" is not proof that the requested object is absent.
  if (exitCode === 3 || exitCode === 4) return "not-found";
  return "command-failed";
}

function failureMessage(
  kind: RcloneErrorKind,
  command: string,
  exitCode: number | null,
  stderr: string,
): string {
  const detail = stderr === "" ? "" : `: ${stderr}`;
  if (kind === "missing-cli")
    return `rclone executable not found${detail}`;
  if (kind === "authentication")
    return `rclone authentication failed${detail}`;
  if (kind === "not-found") return `rclone path not found${detail}`;
  return `rclone ${command} failed with exit code ${exitCode ?? "unknown"}${detail}`;
}

function jsonText(command: RcloneCommand, output: Buffer): string {
  const text = output.toString("utf8").trim();
  if (text === "")
    throw new RcloneError(
      "protocol",
      `rclone ${command} returned empty JSON output`,
      { command },
    );
  return text;
}

function parseJsonArrayOutput(
  command: RcloneCommand,
  output: Buffer,
): RcloneLsjsonEntry[] {
  const text = jsonText(command, output);
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new RcloneError(
      "protocol",
      `rclone ${command} returned invalid JSON`,
      { command },
    );
  }
  if (!Array.isArray(value))
    throw new RcloneError(
      "protocol",
      `rclone ${command} returned a non-array JSON payload`,
      { command },
    );
  return value as RcloneLsjsonEntry[];
}

function parseJsonObjectOutput(
  command: RcloneCommand,
  output: Buffer,
): RcloneLsjsonEntry {
  const text = jsonText(command, output);
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new RcloneError(
      "protocol",
      `rclone ${command} returned invalid JSON`,
      { command },
    );
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new RcloneError(
      "protocol",
      `rclone ${command} returned an invalid JSON payload`,
      { command },
    );
  return value as RcloneLsjsonEntry;
}

/** True for a remote:path value rather than a local filesystem path. */
export function isRcloneRemotePath(path: string): boolean {
  if (path.startsWith("/") || path.startsWith(".")) return false;
  if (/^[A-Za-z]:[\\/]/.test(path)) return false;
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]*:/.test(path);
}

export class RcloneClient {
  private readonly command: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number | undefined;
  private readonly killGraceMs: number;
  private readonly cwd?: string;

  constructor(options: RcloneClientOptions = {}) {
    this.command = options.command ?? "rclone";
    this.env = { ...options.env };
    this.timeoutMs = options.timeoutMs;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.cwd = options.cwd;
  }

  private childEnv(options: RcloneRunOptions): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...this.env,
      ...options.env,
      RCLONE_ASK_PASSWORD: "false",
      RCLONE_INTERACTIVE: "false",
    };
  }

  private secrets(options: RcloneRunOptions): string[] {
    return collectSecrets(this.childEnv(options));
  }

  async run(
    command: string,
    args: readonly string[],
    options: RcloneRunOptions = {},
    onChunk?: (chunk: Buffer) => void,
  ): Promise<Buffer> {
    if (!(RCLONE_ALLOWED_COMMANDS as readonly string[]).includes(command))
      throw new RcloneError(
        "invalid-command",
        `rclone command is not allowed: ${command}`,
        { command },
      );
    const typed = command as RcloneCommand;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = options.signal;
    if (signal?.aborted)
      throw new RcloneError(
        "cancelled",
        `rclone ${typed} was cancelled`,
        { command: typed },
      );
    const env = this.childEnv(options);
    const secrets = collectSecrets(env);
    const argv = [typed, ...RCLONE_NONINTERACTIVE_FLAGS, ...args];

    return await new Promise<Buffer>((resolvePromise, rejectPromise) => {
      let child: ChildProcess;
      try {
        child = spawn(this.command, argv, {
          shell: false,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env,
          ...(this.cwd === undefined ? {} : { cwd: this.cwd }),
        });
      } catch (error) {
        rejectPromise(
          new RcloneError(
            "command-failed",
            `Failed to start rclone ${typed}: ${redactRcloneText(
              error instanceof Error ? error.message : String(error),
              secrets,
            )}`,
            { command: typed, cause: error },
          ),
        );
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;

      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        signal?.removeEventListener("abort", onAbort);
        callback();
      };

      const killChild = (killSignal: NodeJS.Signals): void => {
        const pid = child.pid;
        if (!pid) return;
        if (process.platform !== "win32") {
          try {
            process.kill(-pid, killSignal);
            return;
          } catch {
            /* Fall back to the direct child below. */
          }
        }
        try {
          child.kill(killSignal);
        } catch {
          /* The process may already have exited. */
        }
      };

      const requestKill = (): void => {
        killChild("SIGTERM");
        if (this.killGraceMs <= 0) {
          killChild("SIGKILL");
          return;
        }
        if (killTimer === undefined)
          killTimer = setTimeout(() => {
            killChild("SIGKILL");
          }, this.killGraceMs);
      };

      const onAbort = (): void => {
        aborted = true;
        requestKill();
      };

      let streamError: Error | undefined;
      child.stdout?.on("data", (chunk: Buffer) => {
        if (streamError || aborted || timedOut) return;
        if (!onChunk) {
          stdoutChunks.push(chunk);
          return;
        }
        try {
          onChunk(chunk);
        } catch (error) {
          streamError =
            error instanceof Error ? error : new Error(String(error));
          requestKill();
        }
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(
          typeof chunk === "string" ? Buffer.from(chunk) : chunk,
        );
      });

      child.on("error", (error: NodeJS.ErrnoException) => {
        const missing = error.code === "ENOENT";
        finish(() => {
          rejectPromise(
            new RcloneError(
              missing ? "missing-cli" : "command-failed",
              missing
                ? `rclone executable not found: ${this.command}. Install rclone or add it to PATH.`
                : `Failed to start rclone ${typed}: ${redactRcloneText(
                    error.message,
                    secrets,
                  )}`,
              { command: typed, cause: error },
            ),
          );
        });
      });

      child.on(
        "close",
        (code: number | null, exitSignal: NodeJS.Signals | null) => {
          finish(() => {
            const rawStderr = Buffer.concat(stderrChunks).toString("utf8");
            const stderr = truncateDetail(
              redactRcloneText(rawStderr, secrets),
            );
            if (aborted) {
              rejectPromise(
                new RcloneError(
                  "cancelled",
                  `rclone ${typed} was cancelled`,
                  {
                    command: typed,
                    exitCode: code,
                    signal: exitSignal,
                    stderr,
                  },
                ),
              );
              return;
            }
            if (timedOut) {
              // Only report fixed labels, never paths or raw invocation arguments.
              let operation: string = typed;
              if (typed === "lsjson") {
                if (args.includes("--stat")) operation = "lsjson --stat";
                else if (args.includes("--recursive")) operation = "lsjson --recursive";
              }
              rejectPromise(
                new RcloneError(
                  "timeout",
                  `rclone ${operation} timed out after ${timeoutMs}ms`,
                  {
                    command: typed,
                    exitCode: code,
                    signal: exitSignal,
                    stderr,
                  },
                ),
              );
              return;
            }
            if (streamError) {
              rejectPromise(streamError);
              return;
            }
            if (code !== 0) {
              const kind = classifyFailure(code, rawStderr);
              rejectPromise(
                new RcloneError(
                  kind,
                  failureMessage(kind, typed, code, stderr),
                  {
                    command: typed,
                    exitCode: code,
                    signal: exitSignal,
                    stderr,
                  },
                ),
              );
              return;
            }
            resolvePromise(Buffer.concat(stdoutChunks));
          });
        },
      );

      if (timeoutMs > 0)
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          requestKill();
        }, timeoutMs);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  async lsjson(
    remotePath: string,
    options: RcloneLsjsonOptions = {},
  ): Promise<RcloneLsjsonEntry[]> {
    const flags: string[] = [];
    if (options.recursive) flags.push("--recursive");
    if (options.filesOnly) flags.push("--files-only");
    if (options.dirsOnly) flags.push("--dirs-only");
    if (options.noMimeType) flags.push("--no-mimetype");
    const output = await this.run("lsjson", [...flags, remotePath], options);
    return parseJsonArrayOutput("lsjson", output);
  }

  async stat(
    remotePath: string,
    options: RcloneRunOptions = {},
  ): Promise<RcloneLsjsonEntry | undefined> {
    try {
      const output = await this.run(
        "lsjson",
        ["--stat", remotePath],
        options,
      );
      return parseJsonObjectOutput("lsjson", output);
    } catch (error) {
      if (error instanceof RcloneError && error.kind === "not-found")
        return undefined;
      throw error;
    }
  }

  private async assertTargetExists(
    command: RcloneCommand,
    destination: string,
    requireFile: boolean,
    options: RcloneRunOptions,
  ): Promise<void> {
    if (isRcloneRemotePath(destination)) {
      const entry = await this.stat(destination, options);
      if (!entry || (requireFile && entry.IsDir === true))
        throw new RcloneError(
          "target-missing",
          `rclone ${command} completed but target is missing: ${redactRcloneText(
            destination,
            this.secrets(options),
          )}`,
          { command },
        );
      return;
    }
    let present = false;
    try {
      const value = statSync(destination);
      present = requireFile ? value.isFile() : true;
    } catch {
      present = false;
    }
    if (!present)
      throw new RcloneError(
        "target-missing",
        `rclone ${command} completed but target is missing: ${redactRcloneText(
          destination,
          this.secrets(options),
        )}`,
        { command },
      );
  }

  /** Copy one file to an exact destination using rclone's default verification. */
  async copyto(
    source: string,
    destination: string,
    { payload, ...options }: RcloneRunOptions & { payload?: boolean } = {},
  ): Promise<void> {
    // Only the payload subprocess is exempt; verification keeps its own deadline.
    await this.run(
      "copyto",
      [source, destination],
      payload
        ? { ...options, timeoutMs: options.timeoutMs ?? this.timeoutMs ?? 0 }
        : options,
    );
    await this.assertTargetExists("copyto", destination, true, options);
  }

  /** Batch-copy a directory/tree with rclone's default verification. */
  async copy(
    source: string,
    destination: string,
    options: RcloneRunOptions = {},
  ): Promise<void> {
    await this.run("copy", [source, destination], options);
    await this.assertTargetExists("copy", destination, false, options);
  }

  async catStream(
    remotePath: string,
    onChunk: (chunk: Buffer) => void,
    options: RcloneRunOptions = {},
  ): Promise<void> {
    await this.run("cat", [remotePath], options, onChunk);
  }

  async cat(
    remotePath: string,
    options: RcloneRunOptions = {},
  ): Promise<string> {
    return (await this.run("cat", [remotePath], options)).toString("utf8");
  }

  async deletefile(
    remotePath: string,
    options: RcloneRunOptions = {},
  ): Promise<void> {
    await this.run("deletefile", [remotePath], options);
  }
}

export function createRcloneClient(
  options: RcloneClientOptions = {},
): RcloneClient {
  return new RcloneClient(options);
}
