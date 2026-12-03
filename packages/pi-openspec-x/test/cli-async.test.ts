import { getEventListeners } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import { runCliProcess, type CliProcessOptions } from "../src/cli-process.ts";
import { OpenspecQueryScope } from "../src/cli-query.ts";
import { runOpenspecJson, probeOpenspecVersion } from "../src/cli.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function fixture(source: string) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "opsx-async-cli-"));
  directories.push(cwd);
  const script = path.join(cwd, "openspec.cjs");
  await fs.writeFile(script, source);
  return {
    cwd,
    run(options: Partial<CliProcessOptions> = {}) {
      return runCliProcess(process.execPath, [script], {
        cwd,
        env: process.env,
        ...options,
      });
    },
  };
}

async function readPid(cwd: string): Promise<number> {
  const marker = path.join(cwd, "pid");
  for (let i = 0; i < 150; i++) {
    try {
      const value = Number(await fs.readFile(marker, "utf8"));
      if (Number.isSafeInteger(value) && value > 0) return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await wait(20);
  }
  throw new Error("CLI fixture did not create its own PID marker.");
}

function expectGone(pid: number) {
  expect(() => process.kill(pid, 0)).toThrow(
    expect.objectContaining({ code: "ESRCH" }),
  );
}

test("a real slow CLI leaves the host responsive and captures both streams", async () => {
  const cli = await fixture(
    `setTimeout(() => { console.log('{"ok":true}'); console.error('note'); }, 180);`,
  );
  let beats = 0;
  const heartbeat = setInterval(() => beats++, 15);
  try {
    const outcome = await cli.run();
    expect(beats).toBeGreaterThan(2);
    expect(outcome).toMatchObject({
      stdout: '{"ok":true}\n',
      stderr: "note\n",
      status: 0,
      signal: null,
    });
  } finally {
    clearInterval(heartbeat);
  }
});

test("timeout closes and reaps a real CLI process", async () => {
  const cli = await fixture(
    `require('node:fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 50);`,
  );
  const outcome = cli.run({ timeoutMs: 1500 }).catch((error: unknown) => error);
  const pid = await readPid(cli.cwd);
  expect(await outcome).toMatchObject({ reason: "timeout" });
  expectGone(pid);
});

test.skipIf(process.platform === "win32")(
  "abort escalates after the grace period if the actual CLI ignores TERM",
  async () => {
    const cli = await fixture(`
    const fs = require('node:fs');
    process.on('SIGTERM', () => fs.writeFileSync('term', 'observed'));
    fs.writeFileSync('pid', String(process.pid));
    setInterval(() => {}, 50);
  `);
    const controller = new AbortController();
    const outcome = cli
      .run({ signal: controller.signal, killGraceMs: 180, timeoutMs: 5000 })
      .catch((error: unknown) => error);
    const pid = await readPid(cli.cwd);
    const started = performance.now();
    controller.abort();
    expect(await outcome).toMatchObject({ reason: "aborted" });
    expect(performance.now() - started).toBeGreaterThanOrEqual(160);
    expect(await fs.readFile(path.join(cli.cwd, "term"), "utf8")).toBe(
      "observed",
    );
    expectGone(pid);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  },
);

test("combined stdout and stderr budget terminates without partial success", async () => {
  const cli = await fixture(`
    require('node:fs').writeFileSync('pid', String(process.pid));
    process.stdout.write('x'.repeat(400));
    process.stderr.write('y'.repeat(400));
    setInterval(() => {}, 60);
  `);
  const outcome = cli
    .run({ maxOutputBytes: 512 })
    .catch((error: unknown) => error);
  const pid = await readPid(cli.cwd);
  expect(await outcome).toMatchObject({ reason: "output-limit" });
  expectGone(pid);
});

test("already-cancelled queries never start the CLI", async () => {
  const cli = await fixture(
    `require('node:fs').writeFileSync('pid', String(process.pid));`,
  );
  await expect(cli.run({ signal: AbortSignal.abort() })).rejects.toMatchObject({
    reason: "aborted",
  });
  await expect(fs.stat(path.join(cli.cwd, "pid"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

async function fakeOpenspec(source: string, scriptedVersion = false) {
  const { cwd } = await fixture(source);
  // Most scenarios exercise a real command after the version preflight.
  const versionProbe = scriptedVersion
    ? ""
    : "if (process.argv[2] === '--version') { console.log('1.14.3'); process.exit(0); }";
  await fs.writeFile(
    path.join(cwd, "openspec"),
    `#!${process.execPath}\n${versionProbe}\n${source}\n`,
    { mode: 0o755 },
  );
  return { cwd, env: { PATH: cwd } };
}

const statusArgs = ["status", "--change", "fixture", "--json"] as const;

test.skipIf(process.platform === "win32")(
  "coalesces real matching queries, isolates cwd/epoch/env, and expires current status",
  async () => {
    const base = await fakeOpenspec(`
    require('node:fs').appendFileSync('calls', 'call\\n');
    const token = process.env.FIXTURE_TOKEN;
    setTimeout(() => console.log(JSON.stringify({artifacts:[], token, cwd:process.cwd(), pid:process.pid})), 90);
  `);
    const scope = new OpenspecQueryScope();
    const options = { ...base, scope, contextEpoch: 1 };
    const query = (extra = {}) =>
      runOpenspecJson<{ pid: number; token?: string; cwd: string }>(
        statusArgs,
        { ...options, ...extra },
      );
    const [first, same] = await Promise.all([query(), query()]);
    expect(same).toEqual(first);
    expect(await query()).toEqual(first);
    expect(await fs.readFile(path.join(base.cwd, "calls"), "utf8")).toBe(
      "call\n",
    );
    const other = path.join(base.cwd, "other");
    await fs.mkdir(other);
    const [nextEpoch, nextCwd, nextEnv] = await Promise.all([
      query({ contextEpoch: 2 }),
      query({ cwd: other }),
      query({ env: { ...base.env, FIXTURE_TOKEN: "distinct" } }),
    ]);
    expect(
      new Set([first.pid, nextEpoch.pid, nextCwd.pid, nextEnv.pid]).size,
    ).toBe(4);
    expect(nextCwd.cwd).toBe(await fs.realpath(other));
    expect(nextEnv.token).toBe("distinct");
    await wait(1050);
    const expired = await query();
    expect(expired.pid).not.toBe(first.pid);
    scope.invalidate();
    expect((await query()).pid).not.toBe(expired.pid);
  },
);

test.skipIf(process.platform === "win32")(
  "invalidating an in-flight generation kills the real process and a retry does not join it",
  async () => {
    const base = await fakeOpenspec(`
    const fs = require('node:fs');
    if (fs.existsSync('pid')) console.log(JSON.stringify({artifacts:[], pid:process.pid}));
    else { fs.writeFileSync('pid', String(process.pid)); setInterval(() => {}, 40); }
  `);
    const scope = new OpenspecQueryScope();
    const options = { ...base, scope };
    const older = runOpenspecJson(statusArgs, options).catch(
      (error: unknown) => error,
    );
    const oldPid = await readPid(base.cwd);
    scope.invalidate();
    const fresh = runOpenspecJson<{ pid: number }>(statusArgs, options);
    expect(await older).toMatchObject({ reason: "aborted" });
    expectGone(oldPid);
    expect((await fresh).pid).not.toBe(oldPid);
  },
);

test.skipIf(process.platform === "win32")(
  "failed probes, nonzero status, and invalid status are retryable",
  async () => {
    const base = await fakeOpenspec(
      `
    const fs = require('node:fs');
    const key = process.argv[2] === '--version' ? 'version-calls' : 'status-calls';
    const n = (fs.existsSync(key) ? Number(fs.readFileSync(key,'utf8')) : 0) + 1;
    fs.writeFileSync(key, String(n));
    if (n === 1) process.exit(4);
    if (key === 'version-calls') console.log('1.14.3');
    else console.log(JSON.stringify(n === 2 ? {artifacts:[{}]} : {artifacts:[], n}));
  `,
      true,
    );
    const options = { ...base, scope: new OpenspecQueryScope() };
    await expect(probeOpenspecVersion(options)).rejects.toMatchObject({
      exitCode: 4,
    });
    await expect(probeOpenspecVersion(options)).resolves.toBe("1.14.3");
    await expect(probeOpenspecVersion(options)).resolves.toBe("1.14.3");
    expect(
      await fs.readFile(path.join(base.cwd, "version-calls"), "utf8"),
    ).toBe("2");
    await expect(runOpenspecJson(statusArgs, options)).rejects.toMatchObject({
      exitCode: 4,
    });
    await expect(runOpenspecJson(statusArgs, options)).rejects.toMatchObject({
      name: "OpenspecJsonParseError",
    });
    await expect(runOpenspecJson(statusArgs, options)).resolves.toEqual({
      artifacts: [],
      n: 3,
    });
    await expect(runOpenspecJson(statusArgs, options)).resolves.toEqual({
      artifacts: [],
      n: 3,
    });
  },
);
