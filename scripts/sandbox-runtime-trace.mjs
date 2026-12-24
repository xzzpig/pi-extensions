import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { withCopy, capabilities, runGroups } from "./sandbox-runtime-test.mjs";
export function assertLoopback(trace) {
  let count = 0;
  for (const line of trace.split("\n")) {
    if (!line.includes("sa_family=AF_INET")) continue;
    assert.doesNotMatch(line, /htons\(53\)/, "unexpected DNS resolver");
    const targets = [
      ...line.matchAll(/(?:inet_addr\(|inet_pton\(AF_INET6, )"([^"]+)"/g),
    ];
    assert.ok(
      targets.length &&
        targets.every((target) =>
          ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(target[1]),
        ),
      `unexpected network target: ${line}`,
    );
    count++;
  }
  assert.ok(count > 0, "missing network trace");
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  assert.equal(process.platform, "linux");
  withCopy(
    "packages/sandbox-runtime",
    (cwd, tmp, env) => {
      if (
        !fs.existsSync(
          path.join(cwd, "vendor/seccomp", process.arch, "apply-seccomp"),
        )
      )
        execFileSync("bun", ["vendor/seccomp/build.ts"], {
          cwd,
          env,
          stdio: "inherit",
        });
      const missing = capabilities(cwd, tmp, env);
      for (const key of ["bwrap", "proc", "socat", "curl", "ssh", "python3"])
        assert.ok(
          !missing[key],
          `cannot verify Linux network isolation: ${key}: ${missing[key]}`,
        );
      return missing;
    },
    (cwd, env, report) => {
      const trace = path.join(path.dirname(report), "network.trace");
      const traces = [];
      // Dual-stack TCP-LISTEN can trigger glibc UDP address-selection probes
      // to :: and 0.0.0.0. Pin socat listeners only in the traced test copy.
      env.SOCAT_DEFAULT_LISTEN_IP = "4";
      runGroups(cwd, env, report, (cmd, args, opts) => {
        const result = spawnSync(
          "strace",
          [
            "--seccomp-bpf",
            "-f",
            "-qq",
            "-s",
            "128",
            "-e",
            "trace=exit_group,connect,sendto,sendmsg,sendmmsg",
            "-o",
            trace,
            cmd,
            ...args,
          ],
          opts,
        );
        if (result.error) throw result.error;
        const log = fs.readFileSync(trace, "utf8");
        assert.ok(log.length, "empty syscall trace");
        traces.push(log);

        console.log(
          "traced:",
          args.filter((arg) => arg.startsWith("./")).length,
          "files",
        );
        return result;
      });
      const combined = traces.join("\n");
      assertLoopback(combined);
      const rows = fs
        .readFileSync(report, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.ok(
        rows.some(
          (row) => row.kind === "policy" && row.part === "Git SSH handshake",
        ),
        "missing SSH policy",
      );
      assert.ok(
        fs.existsSync(path.join(path.dirname(report), "dns-verified")),
        "missing DNS isolation controls",
      );
    },
  );
}
