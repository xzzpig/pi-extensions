import type { SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  OpenspecCliExitError,
  OpenspecCliMissingError,
  OpenspecJsonParseError,
  OpenspecProjectMissingError,
  getOpenspecArtifactInstructions,
  listOpenspecSchemas,
  listOpenspecTemplates,
  probeOpenspecVersion,
  resolveOpenspecBinary,
  resetOpenspecVersionCacheForTests,
  runOpenspecJson,
  type CliProcessRunner,
} from "../src/cli.ts";
import {
  FAKE_CLI_VERSION,
  FAKE_SCHEMAS,
  FAKE_TEMPLATES,
  fakeCliEnv,
  makeFakeCliDir,
  makeTempDir,
} from "./helpers.ts";

beforeEach(() => {
  resetOpenspecVersionCacheForTests();
});

function fakeSpawnResult(
  overrides: Partial<SpawnSyncReturns<string>> = {},
): SpawnSyncReturns<string> {
  const stdout = overrides.stdout ?? "";
  const stderr = overrides.stderr ?? "";
  return {
    pid: 12345,
    output: [null, stdout, stderr],
    stdout,
    stderr,
    status: 0,
    signal: null,
    ...overrides,
  } as SpawnSyncReturns<string>;
}

/** A directory whose PATH holds a real (harmless) executable named openspec. */
function makeDummyBinaryDir(): { env: NodeJS.ProcessEnv; binaryPath: string } {
  const dir = makeTempDir("pi-openspec-x-dummy-bin-");
  const binaryPath = path.join(dir, "openspec");
  fs.writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n", {
    encoding: "utf-8",
    mode: 0o755,
  });
  return { env: fakeCliEnv(dir), binaryPath };
}

describe("resolveOpenspecBinary", () => {
  test("finds an executable openspec on PATH", async () => {
    const cliDir = makeFakeCliDir();
    const resolved = resolveOpenspecBinary(fakeCliEnv(cliDir));
    expect(resolved).toBeDefined();
    expect(path.dirname(resolved as string)).toBe(fs.realpathSync(cliDir));
  });

  test("returns undefined when PATH is empty", async () => {
    expect(resolveOpenspecBinary({ PATH: "" })).toBeUndefined();
  });

  test("returns undefined when the candidate is not executable", async () => {
    const dir = makeTempDir("pi-openspec-x-noexec-");
    fs.writeFileSync(path.join(dir, "openspec"), "#!/bin/sh\n", {
      encoding: "utf-8",
      mode: 0o644,
    });
    expect(resolveOpenspecBinary(fakeCliEnv(dir))).toBeUndefined();
  });
});

describe("probeOpenspecVersion (spawn mocked)", () => {
  test("CLI exists: probes --version through spawn and returns the trimmed version", async () => {
    const { env, binaryPath } = makeDummyBinaryDir();
    const runImpl = vi.fn<CliProcessRunner>(() =>
      fakeSpawnResult({ stdout: "1.14.3\n" }),
    );
    expect(await probeOpenspecVersion({ env, runImpl })).toBe("1.14.3");
    expect(runImpl).toHaveBeenCalledTimes(1);
    const [file, args] = runImpl.mock.calls[0] as [string, string[], unknown];
    expect(file).toBe(fs.realpathSync(binaryPath));
    expect(args).toEqual(["--version"]);
  });

  test("per-session cache: a second probe of the same binary does not spawn again", async () => {
    const { env } = makeDummyBinaryDir();
    const runImpl = vi.fn<CliProcessRunner>(() =>
      fakeSpawnResult({ stdout: "1.14.3\n" }),
    );
    await probeOpenspecVersion({ env, runImpl });
    expect(await probeOpenspecVersion({ env, runImpl })).toBe("1.14.3");
    expect(runImpl).toHaveBeenCalledTimes(1);
  });

  test("CLI missing: empty PATH raises OpenspecCliMissingError without spawning", async () => {
    const runImpl = vi.fn<CliProcessRunner>();
    await expect(
      probeOpenspecVersion({ env: { PATH: "" }, runImpl }),
    ).rejects.toThrow(OpenspecCliMissingError);
    expect(runImpl).not.toHaveBeenCalled();
  });

  test("version change: the cached version wins until the per-session cache is reset", async () => {
    const { env } = makeDummyBinaryDir();
    let versionOutput = "1.14.3";
    const runImpl = vi.fn<CliProcessRunner>(() =>
      fakeSpawnResult({ stdout: `${versionOutput}\n` }),
    );
    expect(await probeOpenspecVersion({ env, runImpl })).toBe("1.14.3");
    versionOutput = "1.14.4";
    expect(await probeOpenspecVersion({ env, runImpl })).toBe("1.14.3");
    resetOpenspecVersionCacheForTests();
    expect(await probeOpenspecVersion({ env, runImpl })).toBe("1.14.4");
  });

  test("spawn-level failure maps to OpenspecCliExitError with a null exit code", async () => {
    const { env } = makeDummyBinaryDir();
    const runImpl = vi.fn<CliProcessRunner>(() =>
      fakeSpawnResult({ error: new Error("spawn EACCES"), status: null }),
    );
    try {
      await probeOpenspecVersion({ env, runImpl });
      expect.unreachable("expected OpenspecCliExitError");
    } catch (error) {
      expect(error).toBeInstanceOf(OpenspecCliExitError);
      const exitError = error as OpenspecCliExitError;
      expect(exitError.exitCode).toBeNull();
      expect(exitError.stderr).toContain("EACCES");
    }
  });

  test("empty version output is rejected instead of cached", async () => {
    const { env } = makeDummyBinaryDir();
    const runImpl = vi.fn<CliProcessRunner>(() =>
      fakeSpawnResult({ stdout: "\n" }),
    );
    await expect(probeOpenspecVersion({ env, runImpl })).rejects.toThrow(
      OpenspecCliExitError,
    );
  });
});

function jsonRunner(reply: () => SpawnSyncReturns<string>): CliProcessRunner {
  return (_file, args) =>
    args[0] === "--version"
      ? fakeSpawnResult({ stdout: FAKE_CLI_VERSION })
      : reply();
}

describe("runOpenspecJson (spawn mocked)", () => {
  test("returns the parsed JSON payload", async () => {
    const { env } = makeDummyBinaryDir();
    const runImpl = vi.fn(
      jsonRunner(() => fakeSpawnResult({ stdout: '{"ok":true}\n' })),
    );
    expect(
      await runOpenspecJson<{ ok: boolean }>(["list", "--json"], {
        env,
        runImpl,
      }),
    ).toEqual({ ok: true });
    expect(runImpl).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      ["list", "--json"],
      expect.any(Object),
    );
  });

  test("non-zero exit raises OpenspecCliExitError with code and stderr", async () => {
    const { env } = makeDummyBinaryDir();
    const runImpl = vi.fn(
      jsonRunner(() => fakeSpawnResult({ status: 2, stderr: "boom\n" })),
    );
    try {
      await runOpenspecJson(["list", "--json"], { env, runImpl });
      expect.unreachable("expected OpenspecCliExitError");
    } catch (error) {
      expect(error).toBeInstanceOf(OpenspecCliExitError);
      const exitError = error as OpenspecCliExitError;
      expect(exitError.exitCode).toBe(2);
      expect(exitError.stderr).toBe("boom");
      expect(exitError.args).toEqual(["list", "--json"]);
    }
  });

  test("the structured no-root diagnostic is distinct from ordinary command failures", async () => {
    const { env } = makeDummyBinaryDir();
    const runImpl = jsonRunner(() =>
      fakeSpawnResult({
        status: 1,
        stdout: JSON.stringify({
          root: null,
          changes: [],
          status: [{ code: "no_openspec_root" }],
        }),
      }),
    );
    await expect(
      runOpenspecJson(["list", "--json"], { env, runImpl }),
    ).rejects.toThrow(OpenspecProjectMissingError);
  });

  test("bad JSON raises OpenspecJsonParseError carrying the raw stdout", async () => {
    const { env } = makeDummyBinaryDir();
    const runImpl = vi.fn(
      jsonRunner(() => fakeSpawnResult({ stdout: "not json at all" })),
    );
    try {
      await runOpenspecJson(["schemas", "--json"], { env, runImpl });
      expect.unreachable("expected OpenspecJsonParseError");
    } catch (error) {
      expect(error).toBeInstanceOf(OpenspecJsonParseError);
      const parseError = error as OpenspecJsonParseError;
      expect(parseError.stdout).toBe("not json at all");
      expect(parseError.args).toEqual(["schemas", "--json"]);
    }
  });
});

describe("openspec CLI integration (real spawn, fake binary)", () => {
  test.each(["1.13.0", "2.2.0", "99.0.0-rc.1", "../unsafe"])(
    "uses valid schema output without consulting the CLI version (%s)",
    async (version) => {
      const options = { env: fakeCliEnv(makeFakeCliDir({ version })) };
      await expect(listOpenspecSchemas(options)).resolves.toEqual(FAKE_SCHEMAS);
    },
  );
  test("version, schemas, and templates round-trip end to end", async () => {
    const options = { env: fakeCliEnv(makeFakeCliDir()) };
    expect(await probeOpenspecVersion(options)).toBe(FAKE_CLI_VERSION);
    const schemas = await listOpenspecSchemas(options);
    expect(schemas).toEqual(FAKE_SCHEMAS);
    expect(schemas[0]?.artifacts).toEqual([
      "proposal",
      "specs",
      "design",
      "tasks",
    ]);
    const templates = await listOpenspecTemplates(options);
    expect(templates).toEqual(FAKE_TEMPLATES);
    expect(templates.proposal?.path).toBe("/tmp/fake-templates/proposal.md");
  });

  test("a real missing CLI raises OpenspecCliMissingError", async () => {
    await expect(listOpenspecSchemas({ env: { PATH: "" } })).rejects.toThrow(
      OpenspecCliMissingError,
    );
  });

  test("a real non-zero exit raises OpenspecCliExitError", async () => {
    const options = { env: fakeCliEnv(makeFakeCliDir({ schemasExitCode: 3 })) };
    try {
      await listOpenspecSchemas(options);
      expect.unreachable("expected OpenspecCliExitError");
    } catch (error) {
      expect(error).toBeInstanceOf(OpenspecCliExitError);
      expect((error as OpenspecCliExitError).exitCode).toBe(3);
      expect((error as OpenspecCliExitError).stderr).toBe("boom");
    }
  });

  test("a real bad-JSON response raises OpenspecJsonParseError", async () => {
    const options = {
      env: fakeCliEnv(
        makeFakeCliDir({ schemasStdout: "<html>not json</html>" }),
      ),
    };
    await expect(listOpenspecSchemas(options)).rejects.toThrow(
      OpenspecJsonParseError,
    );
  });

  test("schema entries missing required fields raise OpenspecJsonParseError", async () => {
    const options = {
      env: fakeCliEnv(
        makeFakeCliDir({ schemasStdout: JSON.stringify([{ name: "x" }]) }),
      ),
    };
    await expect(listOpenspecSchemas(options)).rejects.toThrow(
      OpenspecJsonParseError,
    );
  });

  test("template values missing required fields raise OpenspecJsonParseError", async () => {
    const options = {
      env: fakeCliEnv(
        makeFakeCliDir({
          templatesStdout: JSON.stringify({ proposal: { source: "package" } }),
        }),
      ),
    };
    await expect(listOpenspecTemplates(options)).rejects.toThrow(
      OpenspecJsonParseError,
    );
  });
});

describe("getOpenspecArtifactInstructions", () => {
  test("validates and returns the fields the plan flow renders", async () => {
    const { env } = makeDummyBinaryDir();
    const runImpl = jsonRunner(() =>
      fakeSpawnResult({
        stdout: JSON.stringify({
          artifactId: "proposal",
          changeName: "change-a",
          instruction: "Draft it.",
          template: "# Proposal",
          context: "Chinese",
          rules: ["Be concise"],
          resolvedOutputPath: "/p/proposal.md",
          unknownField: "ignored",
        }),
      }),
    );

    expect(
      await getOpenspecArtifactInstructions("proposal", "change-a", {
        env,
        runImpl,
      }),
    ).toEqual({
      artifactId: "proposal",
      changeName: "change-a",
      instruction: "Draft it.",
      template: "# Proposal",
      context: "Chinese",
      rules: ["Be concise"],
      resolvedOutputPath: "/p/proposal.md",
    });
  });

  test("omits absent optional fields and rejects a missing instruction", async () => {
    const { env } = makeDummyBinaryDir();
    const minimal = jsonRunner(() =>
      fakeSpawnResult({
        stdout: JSON.stringify({
          artifactId: "proposal",
          changeName: "change-a",
          instruction: "Do it.",
        }),
      }),
    );
    expect(
      await getOpenspecArtifactInstructions("proposal", "change-a", {
        env,
        runImpl: minimal,
      }),
    ).toEqual({
      artifactId: "proposal",
      changeName: "change-a",
      instruction: "Do it.",
    });

    const missing = jsonRunner(() =>
      fakeSpawnResult({
        stdout: JSON.stringify({ artifactId: "proposal", changeName: "c" }),
      }),
    );
    await expect(
      getOpenspecArtifactInstructions("proposal", "c", {
        env,
        runImpl: missing,
      }),
    ).rejects.toThrow(OpenspecJsonParseError);
  });
});
