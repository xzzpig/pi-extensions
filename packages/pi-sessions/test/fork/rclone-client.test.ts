import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  RCLONE_ALLOWED_COMMANDS,
  RcloneClient,
  RcloneError,
  createRcloneClient,
  redactRcloneText,
} from "../../src/fork/rclone/client.ts";

interface Invocation {
  argv: string[];
  stdinIsTTY: boolean;
  askPasswordEnv?: string;
  interactiveEnv?: string;
  customEnv?: string;
}

const fakeCliSource = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const mode = process.env.FAKE_RCLONE_MODE || "ok";
const logFile = process.env.FAKE_RCLONE_LOG;
if (logFile) {
  appendFileSync(logFile, JSON.stringify({
    argv: args,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    askPasswordEnv: process.env.RCLONE_ASK_PASSWORD,
    interactiveEnv: process.env.RCLONE_INTERACTIVE,
    customEnv: process.env.FAKE_RCLONE_ECHO_SECRET,
  }) + "\\n");
}

if (mode === "fail") {
  process.stderr.write(process.env.FAKE_RCLONE_STDERR || "failed");
  process.exit(Number(process.env.FAKE_RCLONE_EXIT || "1"));
}
if (mode === "hang") {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"]);
  process.on("SIGTERM", () => {});
  const pidFile = process.env.FAKE_RCLONE_PID_FILE;
  if (pidFile) writeFileSync(pidFile, JSON.stringify({ parent: process.pid, child: child.pid }));
  setInterval(() => {}, 1000);
} else {
  const command = args[0];
  if (command === "lsjson") {
    if (args.includes("--stat")) {
      process.stdout.write(JSON.stringify({
        Name: "target",
        Path: "target",
        Size: 1,
        ModTime: "2026-01-01T00:00:00Z",
        IsDir: false,
      }));
    } else {
      process.stdout.write("[]");
    }
  } else if (command === "cat") {
    const flags = args.slice(1).filter((arg) => !arg.startsWith("--"));
    process.stdout.write("cat:" + (flags.at(-1) || ""));
  } else {
    process.exit(0);
  }
}
`;

function fakeEnv(dir: string): {
  cli: string;
  log: string;
  pidFile: string;
  marker: string;
} {
  const cli = join(dir, "fake-rclone.mjs");
  writeFileSync(cli, fakeCliSource);
  chmodSync(cli, 0o755);
  return {
    cli,
    log: join(dir, "invocations.jsonl"),
    pidFile: join(dir, "pids.json"),
    marker: join(dir, "shell-marker"),
  };
}

function readLog(file: string): Invocation[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8").trim();
  if (!text) return [];
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Invocation);
}

function writeHangFixture(cli: string): void {
  writeFileSync(
    cli,
    `#!/bin/sh
trap '' TERM
(
  trap '' TERM
  while :; do sleep 60; done
) &
child=$!
pid_file=${'$'}{FAKE_RCLONE_PID_FILE:?}
temporary="${'$'}{pid_file}.tmp.${'$'}${'$'}"
printf '{"parent":%s,"child":%s}\\n' "${'$'}${'$'}" "${'$'}child" > "${'$'}temporary"
mv "${'$'}temporary" "${'$'}pid_file"
while :; do sleep 60; done
`,
  );
  chmodSync(cli, 0o755);
}

function clientFor(
  cli: string,
  log: string,
  env: NodeJS.ProcessEnv = {},
  options: { timeoutMs?: number; killGraceMs?: number } = {},
): RcloneClient {
  return createRcloneClient({
    command: cli,
    env: { FAKE_RCLONE_LOG: log, ...env },
    ...options,
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    if (state === "Z") return false;
  } catch {
    /* Not on procfs; keep the kill(0) result. */
  }
  return true;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition was not met before timeout");
}

test("uses independent argv, no shell, and noninteractive flags/env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-"));
  try {
    const { cli, log, marker } = fakeEnv(dir);
    const client = clientFor(cli, log);
    const remotePath = `nas:dir/a b;$(touch ${marker}).jsonl`;
    const entries = await client.lsjson(remotePath, {
      recursive: true,
      filesOnly: true,
    });
    assert.deepEqual(entries, []);
    assert.equal(existsSync(marker), false);
    const invocations = readLog(log);
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0]!.argv, [
      "lsjson",
      "--ask-password=false",
      "--interactive=false",
      "--recursive",
      "--files-only",
      remotePath,
    ]);
    assert.equal(invocations[0]!.stdinIsTTY, false);
    assert.equal(invocations[0]!.askPasswordEnv, "false");
    assert.equal(invocations[0]!.interactiveEnv, "false");

    const text = await client.cat("nas:some file;$(x)");
    assert.equal(text, "cat:nas:some file;$(x)");
    const second = readLog(log)[1]!;
    assert.deepEqual(second.argv, [
      "cat",
      "--ask-password=false",
      "--interactive=false",
      "nas:some file;$(x)",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lsjson timeouts expose only the operation and effective deadline, without retries", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-query-timeout-"));
  try {
    const { cli, log } = fakeEnv(dir);
    const client = clientFor(cli, log, { FAKE_RCLONE_MODE: "hang" }, { killGraceMs: 50 });
    const timer = t.mock.method(globalThis, "setTimeout");
    const path = "nas:private-project/session";
    const cases = [
      ["lsjson", () => client.lsjson(path)],
      ["lsjson --recursive", () => client.lsjson(path, { recursive: true })],
      ["lsjson --stat", () => client.stat(path)],
    ] as const;
    for (const [label, run] of cases) {
      const before = readLog(log).length;
      timer.mock.resetCalls();
      const result = assert.rejects(run(), {
        kind: "timeout",
        command: "lsjson",
        message: `rclone ${label} timed out after 120000ms`,
      });
      // Fire the real deadline callback after the fake CLI logs its invocation.
      const [expire, delay] = timer.mock.calls[0]!.arguments;
      assert.equal(delay, 120_000);
      await waitFor(() => readLog(log).length > before);
      expire();
      await result;
      assert.equal(readLog(log).length, before + 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only payload copyto skips the implicit deadline, not its stat", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-deadline-"));
  try {
    const { cli, log } = fakeEnv(dir);
    const timer = t.mock.method(globalThis, "setTimeout");
    const delays = () => timer.mock.calls.map((call) => call.arguments[1]);
    const check = async (
      client: RcloneClient,
      options: Parameters<RcloneClient["copyto"]>[2],
      transfer: number[],
      stat: number[],
    ) => {
      timer.mock.resetCalls();
      const result = client.copyto("source", "nas:target", options);
      // run registers its timer synchronously, before the child can exit.
      const initial = delays();
      await result;
      assert.deepEqual(initial, transfer);
      assert.deepEqual(delays(), [...transfer, ...stat]);
    };
    const client = clientFor(cli, log);
    const explicit = clientFor(cli, log, {}, { timeoutMs: 120_000 });
    await check(client, {}, [120_000], [120_000]);
    await check(client, { payload: true }, [], [120_000]);
    await check(explicit, { payload: true }, [120_000], [120_000]);
    await check(explicit, { payload: true, timeoutMs: 30_000 }, [30_000], [30_000]);
    await check(explicit, { payload: true, timeoutMs: 0 }, [], []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transfers use rclone default verification without checksum or content readback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-verify-"));
  try {
    const { cli, log } = fakeEnv(dir);
    const source = join(dir, "source.jsonl");
    const sourceDir = join(dir, "companions");
    writeFileSync(source, "{}\n");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "run.txt"), "x");
    const client = clientFor(cli, log);

    const fileTarget = "nas:pi-sessions/slug/source.jsonl";
    await client.copyto(source, fileTarget);
    const first = readLog(log);
    assert.deepEqual(
      first.map((entry) => entry.argv[0]),
      ["copyto", "lsjson"],
    );
    assert.deepEqual(first[0]!.argv, [
      "copyto",
      "--ask-password=false",
      "--interactive=false",
      source,
      fileTarget,
    ]);
    assert.deepEqual(first[1]!.argv, [
      "lsjson",
      "--ask-password=false",
      "--interactive=false",
      "--stat",
      fileTarget,
    ]);
    const allArgs = first.flatMap((entry) => entry.argv);
    for (const forbiddenFlag of [
      "--checksum",
      "--ignore-checksum",
      "--size-only",
      "--ignore-times",
      "--no-check-dest",
      "--ignore-existing",
      "--hash",
    ])
      assert.equal(allArgs.includes(forbiddenFlag), false, forbiddenFlag);
    for (const forbiddenCommand of [
      "cat",
      "hashsum",
      "check",
      "lsf",
      "md5sum",
      "sha1sum",
      "sync",
      "purge",
    ])
      assert.equal(
        first.some((entry) => entry.argv[0] === forbiddenCommand),
        false,
        forbiddenCommand,
      );

    writeFileSync(log, "");
    const directoryTarget = "nas:pi-sessions/slug/companions";
    await client.copy(sourceDir, directoryTarget);
    const second = readLog(log);
    assert.deepEqual(
      second.map((entry) => entry.argv[0]),
      ["copy", "lsjson"],
    );
    assert.equal(second[0]!.argv.includes("--checksum"), false);
    assert.equal(second[1]!.argv.includes("--stat"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing executable is classified without spawning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-missing-"));
  try {
    const client = clientFor(join(dir, "no-such-rclone"), join(dir, "log"));
    await assert.rejects(
      client.lsjson("nas:pi-sessions"),
      (error: unknown) =>
        error instanceof RcloneError &&
        error.kind === "missing-cli" &&
        /rclone/i.test(error.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("authentication failures are classified and secrets are redacted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-auth-"));
  try {
    const { cli, log } = fakeEnv(dir);
    const stderr =
      "401 Unauthorized: authentication failed for https://__VG_URL_CREDENTIALS_deadbeef@example.test/path?token=querysecret password=passsecret Authorization: Bearer bearersecret envsecret";
    const client = clientFor(cli, log, {
      FAKE_RCLONE_MODE: "fail",
      FAKE_RCLONE_STDERR: stderr,
      RCLONE_CONFIG_PASS: "envsecret",
      FAKE_RCLONE_ECHO_SECRET: "envsecret",
    });
    await assert.rejects(
      client.lsjson("nas:pi-sessions"),
      (error: unknown) => {
        assert.ok(error instanceof RcloneError);
        assert.equal(error.kind, "authentication");
        assert.match(error.message, /authentication/i);
        for (const secret of [
          "__VG_URL_CREDENTIALS_deadbeef",
          "querysecret",
          "passsecret",
          "bearersecret",
          "envsecret",
        ]) {
          assert.equal(error.message.includes(secret), false, secret);
          assert.equal(error.stderr?.includes(secret), false, secret);
        }
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redacts credential patterns in general failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-redact-"));
  try {
    const { cli, log } = fakeEnv(dir);
    const stderr =
      "failed --password=flagsecret token=tokenvalue https://__VG_URL_CREDENTIALS_cafebabe@host/x RCLONE_CONFIG_PASS=inlinepass";
    const client = clientFor(cli, log, {
      FAKE_RCLONE_MODE: "fail",
      FAKE_RCLONE_STDERR: stderr,
      FAKE_RCLONE_EXIT: "1",
    });
    await assert.rejects(client.deletefile("nas:pi-sessions/x.jsonl"), (error: unknown) => {
      assert.ok(error instanceof RcloneError);
      assert.equal(error.kind, "command-failed");
      for (const secret of [
        "flagsecret",
        "tokenvalue",
        "__VG_URL_CREDENTIALS_cafebabe",
        "inlinepass",
      ]) {
        assert.equal(error.message.includes(secret), false, secret);
        assert.equal(error.stderr?.includes(secret), false, secret);
      }
      return true;
    });
    assert.equal(
      redactRcloneText("password=hunter2 https://user:pass@example.test/x"),
      "password=*** https://***@example.test/x",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancellation and timeout kill and reap the child process group", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-cancel-"));
  try {
    const { cli, log, pidFile } = fakeEnv(dir);
    writeHangFixture(cli);
    const client = clientFor(
      cli,
      log,
      { FAKE_RCLONE_PID_FILE: pidFile },
      { killGraceMs: 50 },
    );
    const controller = new AbortController();
    const running = client.copyto("source", "nas:pi-sessions/file", {
      payload: true,
      signal: controller.signal,
    });
    await waitFor(() => existsSync(pidFile));
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as {
      parent: number;
      child: number;
    };
    assert.ok(Number.isSafeInteger(pids.parent) && pids.parent > 0);
    assert.ok(Number.isSafeInteger(pids.child) && pids.child > 0);
    assert.notEqual(pids.parent, pids.child);
    assert.equal(pidAlive(pids.parent), true);
    assert.equal(pidAlive(pids.child), true);
    controller.abort();
    await assert.rejects(
      running,
      (error: unknown) =>
        error instanceof RcloneError && error.kind === "cancelled",
    );
    await waitFor(() => !pidAlive(pids.parent) && !pidAlive(pids.child));

    const preAborted = new AbortController();
    preAborted.abort();
    const logBefore = readLog(log).length;
    await assert.rejects(
      client.lsjson("nas:pi-sessions", { signal: preAborted.signal }),
      (error: unknown) =>
        error instanceof RcloneError && error.kind === "cancelled",
    );
    assert.equal(readLog(log).length, logBefore);

    const timeoutPidFile = `${pidFile}.timeout`;
    const timeoutClient = clientFor(
      cli,
      log,
      { FAKE_RCLONE_PID_FILE: timeoutPidFile },
      { timeoutMs: 1_000, killGraceMs: 50 },
    );
    const timeoutResult = assert.rejects(
      timeoutClient.stat("nas:pi-sessions"),
      (error: unknown) =>
        error instanceof RcloneError &&
        error.kind === "timeout" &&
        error.message === "rclone lsjson --stat timed out after 1000ms",
    );
    await waitFor(() => existsSync(timeoutPidFile));
    const timeoutPids = JSON.parse(readFileSync(timeoutPidFile, "utf8")) as {
      parent: number;
      child: number;
    };
    assert.ok(Number.isSafeInteger(timeoutPids.parent) && timeoutPids.parent > 0);
    assert.ok(Number.isSafeInteger(timeoutPids.child) && timeoutPids.child > 0);
    assert.notEqual(timeoutPids.parent, timeoutPids.child);
    assert.equal(pidAlive(timeoutPids.parent), true);
    assert.equal(pidAlive(timeoutPids.child), true);
    await timeoutResult;
    await waitFor(
      () => !pidAlive(timeoutPids.parent) && !pidAlive(timeoutPids.child),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allows only the generic rclone operations and refuses sync/purge", async () => {
  assert.deepEqual(RCLONE_ALLOWED_COMMANDS, [
    "lsjson",
    "copyto",
    "copy",
    "cat",
    "deletefile",
  ]);
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-allow-"));
  try {
    const { cli, log } = fakeEnv(dir);
    const client = clientFor(cli, log);
    for (const command of ["sync", "purge"]) {
      await assert.rejects(
        client.run(command, ["nas:a", "nas:b"]),
        (error: unknown) =>
          error instanceof RcloneError && error.kind === "invalid-command",
      );
    }
    assert.deepEqual(readLog(log), []);

    await client.deletefile("nas:pi-sessions/x.jsonl");
    assert.deepEqual(readLog(log)[0]!.argv, [
      "deletefile",
      "--ask-password=false",
      "--interactive=false",
      "nas:pi-sessions/x.jsonl",
    ]);

    const missingClient = clientFor(cli, log, {
      FAKE_RCLONE_MODE: "fail",
      FAKE_RCLONE_STDERR: "directory not found",
      FAKE_RCLONE_EXIT: "3",
    });
    assert.equal(await missingClient.stat("nas:pi-sessions/missing"), undefined);
    const missingFileClient = clientFor(cli, log, {
      FAKE_RCLONE_MODE: "fail",
      FAKE_RCLONE_STDERR: "object not found",
      FAKE_RCLONE_EXIT: "4",
    });
    assert.equal(
      await missingFileClient.stat("nas:pi-sessions/missing-file"),
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host resolution failures are not classified as missing remote objects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rclone-client-host-failure-"));
  try {
    const { cli, log } = fakeEnv(dir);
    const client = clientFor(cli, log, {
      FAKE_RCLONE_MODE: "fail",
      FAKE_RCLONE_STDERR: "lookup nas: no such host",
      FAKE_RCLONE_EXIT: "1",
    });
    await assert.rejects(
      client.stat("nas:pi-sessions/missing"),
      (error: unknown) =>
        error instanceof RcloneError &&
        error.kind === "command-failed" &&
        error.exitCode === 1,
    );
    await assert.rejects(
      client.lsjson("nas:pi-sessions"),
      (error: unknown) =>
        error instanceof RcloneError &&
        error.kind === "command-failed" &&
        error.exitCode === 1,
    );
    assert.equal(readLog(log).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
