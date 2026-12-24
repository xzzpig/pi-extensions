import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
export function workspace(cwd, work) {
  const base = fs.realpathSync(os.tmpdir());
  const forbidden = /^\/(bin|usr|lib64?|System|private|dev|etc)(\/|$)/;
  const parent = forbidden.test(base)
    ? path.dirname(fs.realpathSync(cwd))
    : base;
  if (forbidden.test(parent)) throw new Error("no suitable test HOME");
  const tmp = fs.mkdtempSync(path.join(parent, "srt-local-"));
  try {
    const HOME = path.join(tmp, "home");
    fs.mkdirSync(HOME);
    const rc = path.join(HOME, ".bashrc");
    fs.writeFileSync(rc, "# sandbox test fixture\n");
    if (!fs.readFileSync(rc).length) throw new Error("empty .bashrc");
    const env = { ...process.env, HOME };
    for (const key of [
      "CURL_HOME",
      "XDG_CONFIG_HOME",
      "WGETRC",
      "SSH_AUTH_SOCK",
      "SSH_AGENT_PID",
      "GIT_SSH",
      "GIT_SSH_COMMAND",
      "GIT_SSH_VARIANT",
    ])
      delete env[key];
    for (const key of Object.keys(env))
      if (/^(https?|all|no)_proxy$/i.test(key)) delete env[key];
    return work(tmp, env);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function probe(cmd, args, options) {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: 10000,
    ...options,
  });
  if (r.error) throw r.error;
  if (r.signal) throw new Error(`${cmd}: ${r.signal}`);
  return r;
}
export function capabilities(cwd, tmp, env, probeCommand = probe) {
  const options = { cwd, env, encoding: "utf8", timeout: 10000 };
  const missing = {};
  console.log("Bun", execFileSync("bun", ["--version"], options).trim());
  for (const tool of [
    "ssh",
    "git",
    "curl",
    "wget",
    "zsh",
    "python3",
    ...(process.platform === "linux"
      ? ["bwrap", "socat", "nc", "timeout"]
      : []),
  ]) {
    const result = probeCommand("sh", ["-c", `command -v ${tool}`], options);
    if (result.status === 1 || result.status === 127)
      missing[tool] = "not found";
    else if (result.status) throw new Error(`cannot resolve ${tool}`);
  }
  if (process.platform === "linux") {
    fs.accessSync(
      path.join(cwd, "vendor/seccomp", process.arch, "apply-seccomp"),
      fs.constants.X_OK,
    );
    if (!missing.bwrap) {
      const flags = [
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--unshare-user",
        "--unshare-pid",
      ];
      const single = probeCommand(
        "bwrap",
        [...flags, "--cap-drop", "ALL", "--proc", "/proc", "true"],
        options,
      );
      if (single.status) {
        if (
          !/mount proc.*(Operation not permitted|Permission denied)/i.test(
            single.stderr,
          )
        )
          throw new Error(single.stderr || "private proc probe failed");
        missing.proc = single.stderr.trim();
      }
      const nested = [...flags, "--unshare-net", "--proc", "/proc"];
      const diag = probeCommand(
        "bwrap",
        [...nested, "bwrap", ...nested, "true"],
        options,
      );
      console.log(
        "nested bwrap (diagnostic only):",
        diag.status,
        diag.stderr.trim(),
      );
    }
    const bin = path.join(tmp, "listener");
    execFileSync(
      "cc",
      [path.join(path.dirname(self), "sandbox-seccomp-probe.c"), "-o", bin],
      options,
    );
    const listener = probeCommand(bin, [], options);
    if (listener.status === 2) missing.listener = "EBUSY";
    else if (listener.status)
      throw new Error(listener.stderr || "listener probe failed");
  }
  return missing;
}
export function groups(cwd) {
  const files = fs
    .globSync("**/*{.test,_test,.spec,_spec}.{js,jsx,ts,tsx,mjs,mts,cjs,cts}", {
      cwd,
      exclude: ["node_modules/**", "**/node_modules/**"],
    })
    .sort()
    .map((f) => "./" + f);
  const control = "./test/control-fd.test.ts";
  if (!files.includes(control) || files.length < 2)
    throw new Error("incomplete test discovery");
  return [[control], files.filter((f) => f !== control)];
}
export function summary(result) {
  if (
    !result ||
    ![result.policy, result.environment, result.total].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    result.total < Math.max(result.policy, result.environment) ||
    result.total > result.policy + result.environment
  )
    throw new Error("missing sandbox-runtime results");
  return `sandbox-runtime ${result.total ? "部分验证" : "无新增跳过"}：公网策略 ${result.policy}，环境缺口 ${result.environment}，共涉及 ${result.total} 个用例`;
}
export function runLocalChecks(source) {
  return withCopy(source, capabilities, runGroups);
}
export function withCopy(source, detect, execute) {
  source = path.resolve(source);
  return workspace(source, (tmp, env) => {
    const cwd = path.join(tmp, "package");
    fs.cpSync(source, cwd, {
      recursive: true,
      filter: (f) => f !== path.join(source, "node_modules"),
    });
    fs.symlinkSync(
      path.resolve(source, "../../node_modules"),
      path.join(tmp, "node_modules"),
      "dir",
    );
    fs.symlinkSync(
      path.join(source, "node_modules"),
      path.join(cwd, "node_modules"),
      "dir",
    );
    const missing = detect(cwd, tmp, env);
    const report = path.join(tmp, "gaps.jsonl");
    fs.writeFileSync(report, "");
    fs.writeFileSync(
      path.join(cwd, "test/.local-checks.json"),
      JSON.stringify({ missing, report }),
      { flag: "wx" },
    );
    return execute(cwd, env, report);
  });
}
export function runGroups(cwd, env, report, spawn = spawnSync) {
  const failures = [];
  // Keep listeners and other handles from leaking across files where Bun
  // supports native isolation. Older Bun still runs the same two groups.
  const help = execFileSync("bun", ["test", "--help"], {
    cwd,
    env,
    encoding: "utf8",
  });
  const flags = help.includes("--isolate") ? ["--isolate"] : [];
  for (const files of groups(cwd)) {
    const result = spawn("bun", ["test", ...flags, ...files], {
      cwd,
      env,
      stdio: "inherit",
    });
    if (result.error || result.status !== 0)
      failures.push(result.error ?? result.signal ?? result.status);
  }
  const ids = { policy: new Set(), environment: new Set() };
  for (const line of new Set(
    fs.readFileSync(report, "utf8").split("\n").filter(Boolean),
  )) {
    const { kind, id, part, reason } = JSON.parse(line);
    if (!["policy", "environment"].includes(kind) || !id || !part || !reason)
      throw new Error("invalid gap");
    console.log(
      `${kind === "policy" ? "POLICY SKIP" : "ENV GAP"} ${id} [${part}]: ${reason}`,
    );
    ids[kind].add(id);
  }
  const counts = {
    policy: ids.policy.size,
    environment: ids.environment.size,
    total: new Set([...ids.policy, ...ids.environment]).size,
  };
  console.log("sandbox-runtime omissions:", counts);
  if (failures.length)
    throw new Error(`sandbox-runtime failed: ${failures.join(", ")}`);
  return counts;
}
