/**
 * OpenSpec CLI integration for pi-openspec-x.
 *
 * Responsibilities:
 * - resolve the `openspec` binary on PATH (self-implemented `which`)
 * - reuse matching queries and successful version probes within their scope
 * - run `--json` subcommands through one execution/parse/validation layer with
 *   typed errors: CLI missing (`OpenspecCliMissingError`), non-zero exit or
 *   spawn failure (`OpenspecCliExitError`), and malformed output
 *   (`OpenspecJsonParseError`)
 *
 * The generic `runOpenspecJson` channel is deliberately reusable: later groups
 * (e.g. the /opsx:flow plan instructions wiring) add more subcommands on top of it
 * without touching the execution plumbing.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  runCliProcess,
  type CliProcessOptions,
  type CliProcessResult,
} from "./cli-process.ts";
import { OpenspecQueryScope } from "./cli-query.ts";

/** The CLI binary pi-openspec-x drives. */
const OPENSPEC_COMMAND = "openspec";

export type CliProcessRunner = (
  file: string,
  args: readonly string[],
  options: CliProcessOptions,
) => CliProcessResult | Promise<CliProcessResult>;

// ── typed errors ────────────────────────────────────────────────────────────

/** The openspec binary could not be found on PATH. */
export class OpenspecCliMissingError extends Error {
  readonly command = OPENSPEC_COMMAND;

  constructor() {
    super(
      `OpenSpec CLI '${OPENSPEC_COMMAND}' was not found on PATH. Install openspec so pi-openspec-x can provide the local workflow skills.`,
    );
    this.name = "OpenspecCliMissingError";
  }
}

/** openspec ran but exited non-zero, or the process could not be executed. */
export class OpenspecCliExitError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(
    args: readonly string[],
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    stderr: string,
  ) {
    const detail = stderr.trim();
    super(
      `openspec ${args.join(" ")} ${exitCode === null ? `failed (${signal ?? "unknown signal"})` : `exited with code ${exitCode}`}${detail ? `: ${detail}` : ""}`,
    );
    this.name = "OpenspecCliExitError";
    this.args = [...args];
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderr = detail;
  }
}

/** The CLI reports that the working directory has no OpenSpec root. */
export class OpenspecProjectMissingError extends Error {
  constructor() {
    super(
      "No OpenSpec root found from the current directory. Run `openspec init` if you want to initialize this project.",
    );
    this.name = "OpenspecProjectMissingError";
  }
}

/** openspec ran successfully but its stdout was not the expected JSON. */
export class OpenspecJsonParseError extends Error {
  readonly args: readonly string[];
  readonly stdout: string;

  constructor(
    args: readonly string[],
    message: string,
    options?: { stdout?: string; cause?: unknown },
  ) {
    super(`openspec ${args.join(" ")} produced invalid JSON: ${message}`);
    this.name = "OpenspecJsonParseError";
    this.args = [...args];
    this.stdout = options?.stdout ?? "";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export function isOpenspecCliMissingError(
  error: unknown,
): error is OpenspecCliMissingError {
  return error instanceof OpenspecCliMissingError;
}

// ── PATH resolution ─────────────────────────────────────────────────────────

function isExecutable(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Self-implemented `which` for the openspec binary. Honors absolute commands,
 * Windows PATHEXT, and every directory in `env.PATH`. Returns the real path of
 * the first executable candidate, or undefined when nothing matches.
 */
export function resolveOpenspecBinary(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (
    path.isAbsolute(OPENSPEC_COMMAND) ||
    OPENSPEC_COMMAND.includes(path.sep)
  ) {
    const resolved = path.resolve(OPENSPEC_COMMAND);
    return isExecutable(resolved) ? resolved : undefined;
  }
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
      : [""];
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${OPENSPEC_COMMAND}${extension}`);
      if (!isExecutable(candidate)) continue;
      try {
        return fs.realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return undefined;
}

// ── command execution ───────────────────────────────────────────────────────

export interface OpenspecCliOptions extends Partial<CliProcessOptions> {
  runImpl?: CliProcessRunner;
  scope?: OpenspecQueryScope;
  contextEpoch?: number;
}

const defaultQueries = new OpenspecQueryScope();
const referenceIds = new WeakMap<object, number>();
let referenceSequence = 0;
function referenceId(ref: object | undefined) {
  if (!ref) return 0;
  const known = referenceIds.get(ref);
  if (known !== undefined) return known;
  const fresh = ++referenceSequence;
  referenceIds.set(ref, fresh);
  return fresh;
}

function envDigest(env: NodeJS.ProcessEnv): string {
  // Treat the full effective environment as relevant; don't store raw values.
  const pairs = Object.keys(env)
    .sort()
    .flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]]));
  return createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}

async function executeOpenspec(
  requestedArgs: readonly string[],
  options: OpenspecCliOptions,
  policy?: { ttlMs: number; validate(stdout: string): void },
): Promise<string> {
  const args = [...requestedArgs];
  const {
    runImpl = runCliProcess,
    scope = defaultQueries,
    contextEpoch = 0,
    timeoutMs,
    maxOutputBytes,
    killGraceMs,
    signal,
  } = options;
  const env = { ...(options.env ?? process.env) };
  const binary = resolveOpenspecBinary(env);
  if (!binary) throw new OpenspecCliMissingError();
  const cwd = fs.realpathSync(options.cwd ?? process.cwd());
  const key = JSON.stringify([
    binary,
    cwd,
    args,
    envDigest(env),
    contextEpoch,
    timeoutMs,
    maxOutputBytes,
    killGraceMs,
    referenceId(runImpl),
    referenceId(signal),
    policy?.ttlMs ?? 0,
  ]);
  return scope.query(
    key,
    signal,
    async (activeSignal) => {
      const result = await runImpl(binary, args, {
        cwd,
        env,
        timeoutMs,
        maxOutputBytes,
        killGraceMs,
        signal: activeSignal,
      });
      const output = successfulOutput(args, result);
      policy?.validate(output);
      return output;
    },
    policy?.ttlMs,
  );
}

function successfulOutput(
  args: readonly string[],
  result: CliProcessResult,
): string {
  if (result.error) {
    throw new OpenspecCliExitError(
      args,
      null,
      result.signal ?? null,
      result.error.message,
    );
  }
  if (result.status !== 0) {
    // With no project, list --json reports a structured diagnostic and exits 1.
    if (
      args[0] === "list" &&
      args.includes("--json") &&
      reportsMissingProject(result.stdout)
    )
      throw new OpenspecProjectMissingError();
    throw new OpenspecCliExitError(
      args,
      result.status,
      result.signal ?? null,
      result.stderr || result.stdout,
    );
  }
  return result.stdout;
}

/**
 * Generic JSON channel for openspec `--json` subcommands. Callers pass the
 * full argument list, e.g. `["instructions", "proposal", "--change", id,
 * "--json"]`.
 */
export async function runOpenspecJson<T>(
  args: readonly string[],
  options: OpenspecCliOptions = {},
): Promise<T> {
  const status = args[0] === "status" && args.includes("--json");
  const stdout = await executeOpenspec(
    args,
    options,
    status
      ? {
          ttlMs: 1000,
          validate(output) {
            const value = parseCliJson<unknown>(output, args);
            if (
              !isRecord(value) ||
              !Array.isArray(value.artifacts) ||
              !value.artifacts.every(
                (artifact) =>
                  isRecord(artifact) &&
                  typeof artifact.id === "string" &&
                  typeof artifact.status === "string",
              )
            )
              throw new OpenspecJsonParseError(
                args,
                "expected a status object with valid artifacts",
              );
          },
        }
      : undefined,
  );
  return parseCliJson<T>(stdout, args);
}

function parseCliJson<T>(stdout: string, args: readonly string[]): T {
  try {
    return JSON.parse(stdout) as T;
  } catch (cause) {
    throw new OpenspecJsonParseError(
      args,
      cause instanceof Error ? cause.message : String(cause),
      { stdout, cause },
    );
  }
}

/** Drop the default scope (including the version cache). Test-only. */
export function resetOpenspecVersionCacheForTests(): void {
  defaultQueries.invalidate();
}

// Version is a cache path component, not a capability or support check.
const SAFE_SEMVER =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function validateOpenspecVersion(output: string): void {
  const version = output.trim();
  if (!version)
    throw new OpenspecCliExitError(
      ["--version"],
      0,
      null,
      "openspec --version produced empty output",
    );
  if (version.length > 100 || !SAFE_SEMVER.test(version))
    throw new Error("OpenSpec CLI did not return a safe semantic version.");
}

/** Cache only a valid cache label; JSON operations don't require this probe. */
export async function probeOpenspecVersion(
  options: OpenspecCliOptions = {},
): Promise<string> {
  const args = ["--version"] as const;
  return (
    await executeOpenspec(args, options, {
      ttlMs: Infinity,
      validate: validateOpenspecVersion,
    })
  ).trim();
}

// ── schemas & templates ─────────────────────────────────────────────────────

/** One entry of `openspec schemas --json`. */
export interface OpenspecSchemaInfo {
  name: string;
  description: string;
  artifacts: string[];
  source: string;
}

/** One value of the `openspec templates --json` object. */
interface OpenspecTemplateInfo {
  path: string;
  source: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reportsMissingProject(stdout: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    // Ordinary command failures can have non-JSON stdout.
    return false;
  }
  return (
    isRecord(value) &&
    value.root === null &&
    Array.isArray(value.status) &&
    value.status.some(
      (entry) => isRecord(entry) && entry.code === "no_openspec_root",
    )
  );
}

/** Validate the portion of `list --json` common to selecting and creating changes. */
export function requireProjectChangeList(value: unknown, project: string) {
  if (isRecord(value) && value.root === null)
    throw new OpenspecProjectMissingError();
  if (
    !isRecord(value) ||
    !isRecord(value.root) ||
    typeof value.root.path !== "string" ||
    !Array.isArray(value.changes)
  )
    throw new OpenspecJsonParseError(
      ["list", "--json"],
      "expected a project root path and a change list",
    );
  if (value.root.path !== project)
    throw new Error(
      "OpenSpec CLI did not resolve the current project as its planning root.",
    );
  return { changes: value.changes, warnings: value.warnings };
}

function typeOf(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function requireString(
  entry: Record<string, unknown>,
  field: string,
  args: readonly string[],
  where: string,
): string {
  const value = entry[field];
  if (typeof value !== "string") {
    throw new OpenspecJsonParseError(
      args,
      `${where}.${field} should be a string, got ${typeOf(value)}`,
    );
  }
  return value;
}

function parseSchemasOutput(
  parsed: unknown,
  args: readonly string[],
): OpenspecSchemaInfo[] {
  if (!Array.isArray(parsed)) {
    throw new OpenspecJsonParseError(
      args,
      `expected a JSON array, got ${typeOf(parsed)}`,
    );
  }
  return parsed.map((entry, index) => {
    const where = `schemas[${index}]`;
    if (!isRecord(entry)) {
      throw new OpenspecJsonParseError(
        args,
        `${where} should be an object, got ${typeOf(entry)}`,
      );
    }
    const artifacts = entry.artifacts;
    if (
      !Array.isArray(artifacts) ||
      !artifacts.every((item) => typeof item === "string")
    ) {
      throw new OpenspecJsonParseError(
        args,
        `${where}.artifacts should be an array of strings`,
      );
    }
    return {
      name: requireString(entry, "name", args, where),
      description: requireString(entry, "description", args, where),
      artifacts: [...artifacts],
      source: requireString(entry, "source", args, where),
    };
  });
}

/** Run `openspec schemas --json` and validate its output. */
export async function listOpenspecSchemas(
  options: OpenspecCliOptions = {},
): Promise<OpenspecSchemaInfo[]> {
  const args = ["schemas", "--json"] as const;
  return parseSchemasOutput(
    await runOpenspecJson<unknown>(args, options),
    args,
  );
}

function parseTemplatesOutput(
  parsed: unknown,
  args: readonly string[],
): Record<string, OpenspecTemplateInfo> {
  if (!isRecord(parsed)) {
    throw new OpenspecJsonParseError(
      args,
      `expected a JSON object, got ${typeOf(parsed)}`,
    );
  }
  const templates: Record<string, OpenspecTemplateInfo> = {};
  for (const [artifact, value] of Object.entries(parsed)) {
    const where = `templates.${artifact}`;
    if (!isRecord(value)) {
      throw new OpenspecJsonParseError(
        args,
        `${where} should be an object, got ${typeOf(value)}`,
      );
    }
    templates[artifact] = {
      path: requireString(value, "path", args, where),
      source: requireString(value, "source", args, where),
    };
  }
  return templates;
}

/** Run `openspec templates --json` and validate its output. */
export async function listOpenspecTemplates(
  options: OpenspecCliOptions = {},
): Promise<Record<string, OpenspecTemplateInfo>> {
  const args = ["templates", "--json"] as const;
  return parseTemplatesOutput(
    await runOpenspecJson<unknown>(args, options),
    args,
  );
}

// ── per-artifact instructions ───────────────────────────────────────────────

/**
 * The validated slice of `openspec instructions <artifact> --change <id> --json`
 * the plan flow consumes. The CLI is the source of truth for what to write;
 * these fields are only what the injection block renders.
 */
export interface OpenspecArtifactInstructions {
  artifactId: string;
  changeName: string;
  instruction: string;
  /** The artifact template the CLI wants written to `resolvedOutputPath`. */
  template?: string;
  /** Project context the CLI returns (openspec/config.yaml context). */
  context?: string;
  rules?: string[];
  resolvedOutputPath?: string;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === "string")
    ? [...value]
    : undefined;
}

/**
 * Run `openspec instructions <artifact> --change <id> --json` and validate the
 * fields the plan flow uses. A missing `instruction` is a parse error: the
 * caller must degrade rather than inject an empty phase block.
 */
export async function getOpenspecArtifactInstructions(
  artifact: string,
  changeId: string,
  options: OpenspecCliOptions = {},
): Promise<OpenspecArtifactInstructions> {
  const args = [
    "instructions",
    artifact,
    "--change",
    changeId,
    "--json",
  ] as const;
  const parsed = await runOpenspecJson<unknown>(args, options);
  if (!isRecord(parsed)) {
    throw new OpenspecJsonParseError(
      args,
      `expected a JSON object, got ${typeOf(parsed)}`,
    );
  }
  const template = optionalString(parsed.template);
  const context = optionalString(parsed.context);
  const rules = optionalStringArray(parsed.rules);
  const resolvedOutputPath = optionalString(parsed.resolvedOutputPath);
  return {
    artifactId: requireString(parsed, "artifactId", args, "instructions"),
    changeName: requireString(parsed, "changeName", args, "instructions"),
    instruction: requireString(parsed, "instruction", args, "instructions"),
    ...(template ? { template } : {}),
    ...(context ? { context } : {}),
    ...(rules ? { rules } : {}),
    ...(resolvedOutputPath ? { resolvedOutputPath } : {}),
  };
}

export async function whichSchema(name: string, options: OpenspecCliOptions) {
  const result = await runOpenspecJson<{ source: string; path: string }>(
    ["schema", "which", name, "--json"],
    options,
  );
  if (!result?.source || !path.isAbsolute(result.path))
    throw new Error("无法确定 OpenSpec Schema 来源");
  return result;
}
