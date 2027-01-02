#!/usr/bin/env node
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const argv = process.argv.slice(2);
const command = argv[0];
const args = argv.slice(1);
const root = process.env.FAKE_RCLONE_ROOT;

function logInvocation() {
  const logPath = process.env.FAKE_RCLONE_LOG;
  if (!logPath) return;
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(
    logPath,
    `${JSON.stringify({ argv, command, args, cwd: process.cwd() })}\n`,
  );
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function isRemotePath(value) {
  if (value.startsWith("/") || value.startsWith(".")) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return false;
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]*:/.test(value);
}

function localPath(value) {
  if (!isRemotePath(value)) return value;
  if (!root) fail("FAKE_RCLONE_ROOT is required for remote paths", 2);
  const index = value.indexOf(":");
  const rest = value.slice(index + 1).replace(/^\/+/, "");
  const target = resolve(root, rest);
  const resolvedRoot = resolve(root);
  const part = relative(resolvedRoot, target);
  if (part === ".." || part.startsWith(`..${sep}`))
    fail(`remote path escapes fake root: ${value}`, 2);
  return target;
}

const knownFlags = new Set([
  "--ask-password=false",
  "--interactive=false",
  "--recursive",
  "--files-only",
  "--dirs-only",
  "--no-mimetype",
  "--stat",
]);

function parseArgs() {
  const flags = new Set();
  const positional = [];
  for (const arg of args) {
    if (arg.startsWith("-")) {
      if (!knownFlags.has(arg)) fail(`unsupported rclone flag: ${arg}`, 2);
      flags.add(arg);
      continue;
    }
    positional.push(arg);
  }
  if (
    !flags.has("--ask-password=false") ||
    !flags.has("--interactive=false")
  )
    fail("interactive mode refused: missing noninteractive flags", 2);
  return { flags, positional };
}

function isoMtime(stat) {
  return stat.mtime.toISOString();
}

function entryFor(local, displayPath, stat, isRoot = false) {
  return {
    Path: isRoot ? "" : displayPath,
    Name: basename(local),
    Size: stat.isDirectory() ? -1 : stat.size,
    MimeType: stat.isDirectory() ? "inode/directory" : "application/octet-stream",
    ModTime: isoMtime(stat),
    IsDir: stat.isDirectory(),
    ID: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`,
  };
}

function collectEntries(local, displayPath, recursive, flags) {
  const stat = statSync(local);
  const entries = [];
  const includeSelf = (entry) => {
    if (flags.has("--files-only") && entry.IsDir) return false;
    if (flags.has("--dirs-only") && !entry.IsDir) return false;
    return true;
  };
  if (!stat.isDirectory()) {
    const entry = entryFor(local, basename(local), stat);
    return includeSelf(entry) ? [entry] : [];
  }
  const visit = (dir, relativeDir) => {
    for (const name of readdirSync(dir).sort()) {
      const child = join(dir, name);
      const childStat = lstatSync(child);
      const childRelative = relativeDir ? `${relativeDir}/${name}` : name;
      const entry = entryFor(child, childRelative, childStat);
      if (includeSelf(entry)) entries.push(entry);
      if (recursive && childStat.isDirectory())
        visit(child, childRelative);
    }
  };
  visit(local, "");
  return entries;
}

function maybeFail(commandName, joined) {
  if (process.env.FAKE_RCLONE_FAIL_AUTH === "1")
    fail(
      "authentication failed: 401 Unauthorized token=FAKE_AUTH_TOKEN_12345",
      1,
    );
  const failCommand = process.env.FAKE_RCLONE_FAIL_COMMAND;
  if (!failCommand || failCommand !== commandName) return;
  const match = process.env.FAKE_RCLONE_FAIL_MATCH;
  if (match && !joined.includes(match)) return;
  const message =
    process.env.FAKE_RCLONE_FAIL_STDERR ??
    `simulated ${commandName} failure for ${joined}`;
  fail(message, Number(process.env.FAKE_RCLONE_FAIL_EXIT ?? "1"));
}

function maybeHook(commandName, source, destination) {
  const hookCommand = process.env.FAKE_RCLONE_HOOK_COMMAND;
  if (!hookCommand || hookCommand !== commandName) return;
  const match = process.env.FAKE_RCLONE_HOOK_MATCH;
  const joined = `${source ?? ""}\0${destination ?? ""}\0${argv.join(" ")}`;
  if (match && !joined.includes(match)) return;
  const target = process.env.FAKE_RCLONE_HOOK_TARGET;
  if (!target) fail("FAKE_RCLONE_HOOK_TARGET is required", 2);
  const action = process.env.FAKE_RCLONE_HOOK_ACTION ?? "append";
  const content = process.env.FAKE_RCLONE_HOOK_CONTENT ?? "changed\n";
  if (action === "append") {
    appendFileSync(target, content);
    return;
  }
  if (action === "overwrite") {
    writeFileSync(target, content);
    return;
  }
  if (action === "replace") {
    const temporary = `${target}.replace-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      writeFileSync(temporary, content);
      renameSync(temporary, target);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    return;
  }
  if (action === "delete") {
    if (existsSync(target)) unlinkSync(target);
    return;
  }
  if (action === "symlink") {
    rmSync(target, { recursive: true, force: true });
    symlinkSync(content, target);
    return;
  }
  if (action === "wait") {
    const deadline = Date.now() + Number(process.env.FAKE_RCLONE_HOOK_TIMEOUT_MS ?? 30_000);
    while (!existsSync(target) && Date.now() < deadline)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    if (!existsSync(target)) fail("test gate timed out", 2);
    return;
  }
  fail(`unsupported hook action: ${action}`, 2);
}

function maybeSleep(commandName) {
  const sleepCommand = process.env.FAKE_RCLONE_SLEEP_COMMAND;
  if (!sleepCommand || sleepCommand !== commandName) return;
  const match = process.env.FAKE_RCLONE_SLEEP_MATCH;
  if (match && !argv.join(" ").includes(match)) return;
  const ms = Number(process.env.FAKE_RCLONE_SLEEP_MS ?? "1000");
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

logInvocation();
maybeFail(command, argv.join(" "));
maybeSleep(command);

if (!command) fail("missing rclone command", 2);
if (!["lsjson", "copyto", "copy", "cat", "deletefile"].includes(command))
  fail(`unsupported fake rclone command: ${command}`, 2);

const { flags, positional } = parseArgs();

if (command === "lsjson") {
  if (positional.length !== 1)
    fail("lsjson expects exactly one path", 2);
  const target = localPath(positional[0]);
  if (!existsSync(target))
    fail(`directory not found: ${positional[0]}`, 3);
  const stat = statSync(target);
  if (flags.has("--stat")) {
    const entry = entryFor(target, "", stat, true);
    process.stdout.write(`${JSON.stringify(entry)}\n`);
    process.exit(0);
  }
  const entries = collectEntries(
    target,
    "",
    flags.has("--recursive"),
    flags,
  );
  process.stdout.write(`${JSON.stringify(entries)}\n`);
  process.exit(0);
}

if (command === "copyto") {
  if (positional.length !== 2)
    fail("copyto expects source and destination", 2);
  const source = localPath(positional[0]);
  const destination = localPath(positional[1]);
  if (!existsSync(source)) fail(`file not found: ${positional[0]}`, 3);
  const sourceStat = statSync(source);
  if (sourceStat.isDirectory())
    fail(`copyto source is a directory: ${positional[0]}`, 1);
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(destination) && statSync(destination).isDirectory())
    fail(`copyto destination is a directory: ${positional[1]}`, 1);
  copyFileSync(source, destination);
  maybeHook(command, source, destination);
  process.exit(0);
}

if (command === "copy") {
  if (positional.length !== 2)
    fail("copy expects source and destination", 2);
  const source = localPath(positional[0]);
  const destination = localPath(positional[1]);
  if (!existsSync(source)) fail(`directory not found: ${positional[0]}`, 3);
  mkdirSync(destination, { recursive: true });
  cpSync(source, destination, { recursive: true });
  maybeHook(command, source, destination);
  process.exit(0);
}

if (command === "cat") {
  if (positional.length !== 1)
    fail("cat expects exactly one path", 2);
  const target = localPath(positional[0]);
  if (!existsSync(target)) fail(`object not found: ${positional[0]}`, 3);
  const stat = statSync(target);
  if (stat.isDirectory()) fail(`cat target is a directory: ${positional[0]}`, 1);
  const content = readFileSync(target);
  await new Promise((done) => process.stdout.write(content, done));
  maybeHook(command, target, undefined);
  process.exit(0);
}

if (command === "deletefile") {
  if (positional.length !== 1)
    fail("deletefile expects exactly one path", 2);
  const target = localPath(positional[0]);
  if (!existsSync(target)) fail(`object not found: ${positional[0]}`, 3);
  const stat = statSync(target);
  if (stat.isDirectory())
    fail(`deletefile target is a directory: ${positional[0]}`, 1);
  unlinkSync(target);
  const deleteThenFailMatch = process.env.FAKE_RCLONE_DELETE_THEN_FAIL_MATCH;
  if (deleteThenFailMatch && positional[0].includes(deleteThenFailMatch))
    fail(
      process.env.FAKE_RCLONE_DELETE_THEN_FAIL_STDERR ??
        `simulated deletefile error after removing ${positional[0]}`,
      1,
    );
  maybeHook(command, target, undefined);
  process.exit(0);
}
