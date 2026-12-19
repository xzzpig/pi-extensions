// Test-only SDK resolution. Never install packages, execute Pi, or read auth/trust.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
const require = createRequire(import.meta.url);
const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const names = [
  "pi-coding-agent",
  "pi-tui",
  "pi-ai",
  "pi-agent-core",
  "pi-schema",
];
const expected = "1.5.2";
const hostTests = [
  "test/native-peer-execute.test.ts",
  "test/goal-workflow-binding-sdk.test.ts",
  "test/plan-entry-sdk.test.ts",
  "test/plan-create-sdk.test.ts",
];
function metadata(dir) {
  const value = JSON.parse(
    fs.readFileSync(path.join(dir, "package.json"), "utf8"),
  );
  return { dir, ...value };
}
function sdkFrom(start) {
  let dir = fs.statSync(start).isDirectory() ? start : path.dirname(start);
  for (let i = 0; i < 8; i++) {
    const file = path.join(dir, "package.json");
    if (fs.existsSync(file)) {
      const data = metadata(dir);
      if (data.name === "@earendil-works/pi-coding-agent") return data;
    }
    const nix = path.join(
      dir,
      "lib/pi/node_modules/@earendil-works/pi-coding-agent",
    );
    if (fs.existsSync(path.join(nix, "package.json"))) return metadata(nix);
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
}
function hostSdk() {
  const override = process.env.OPSX_TEST_SDK_ENTRY;
  if (override) {
    const value = sdkFrom(
      fs.realpathSync(
        override.startsWith("file:") ? fileURLToPath(override) : override,
      ),
    );
    if (!value)
      throw new Error(
        "OPSX_TEST_SDK_ENTRY does not identify a Pi SDK package.",
      );
    return value;
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const binary = path.join(dir, "pi");
    if (!fs.existsSync(binary)) continue;
    const queue = [binary],
      seen = new Set();
    while (queue.length && seen.size < 16) {
      const file = fs.realpathSync(queue.shift());
      // pnpm prepends workspace .bin entries; these are development SDKs,
      // not the installed host this suite is intended to exercise.
      const relative = path.relative(path.resolve(packageRoot, "../.."), file);
      if (
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      )
        continue;
      if (seen.has(file)) continue;
      seen.add(file);
      const found = sdkFrom(file);
      if (found) return found;
      // Nix wrappers hide the unwrapped binary next to the public executable.
      for (const name of fs
        .readdirSync(path.dirname(file))
        .filter((name) => name.startsWith(".pi-wrapped"))
        .slice(0, 8))
        queue.push(path.join(path.dirname(file), name));
    }
  }
  throw new Error(
    "Host SDK not found. Set OPSX_TEST_SDK_ENTRY to the installed Pi 1.5.2 SDK entry; no fallback to workspace shims is allowed.",
  );
}
const mode = process.argv[2];
if (!["test", "typecheck"].includes(mode))
  throw new Error("Usage: host-peer-contracts.mjs test|typecheck");
const sdk = hostSdk();
if (sdk.version !== expected)
  throw new Error(
    `Expected host Pi ${expected}, found ${sdk.version}. Reconcile the approved baseline before running contracts.`,
  );
const alias = {},
  paths = {};
for (const name of names) {
  const pkg = metadata(path.join(path.dirname(sdk.dir), name));
  if (pkg.version !== expected)
    throw new Error(
      `Host ${name} version ${pkg.version} does not match ${expected}.`,
    );
  const key = `@earendil-works/${name}`;
  const entry = pkg.exports?.["."]?.import ?? pkg.main ?? "dist/index.js";
  alias[key] = path.join(pkg.dir, entry);
  paths[key] = [path.join(pkg.dir, pkg.types ?? "dist/index.d.ts")];
  for (const file of [alias[key], paths[key][0]])
    if (!fs.statSync(file).isFile())
      throw new Error(`Missing host entry: ${file}`);
}
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-host-peer-"));
let status = 1;
try {
  // Set isolation before importing peer modules: their runtime directories are
  // captured at module initialization, earlier than per-case fixture setup.
  const runtimeRoot = path.join(temp, "runtime");
  const agentRoot = path.join(temp, "agent-home");
  const dataRoot = path.resolve(temp, "xdg-data");
  fs.mkdirSync(runtimeRoot);
  fs.mkdirSync(agentRoot);
  fs.mkdirSync(dataRoot);
  const childEnv = {
    ...process.env,
    XDG_DATA_HOME: dataRoot,
    TMPDIR: runtimeRoot,
    TMP: runtimeRoot,
    TEMP: runtimeRoot,
    PI_SUBAGENTS_TEMP_ROOT: path.join(runtimeRoot, "native"),
    PI_CODING_AGENT_DIR: agentRoot,
    PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT: sdk.dir,
  };
  console.log(`Host peer ${mode}: Pi ${sdk.version}, ${sdk.dir}`);
  let command, args;
  if (mode === "typecheck") {
    const config = path.join(temp, "tsconfig.json");
    fs.writeFileSync(
      config,
      JSON.stringify(
        {
          extends: path.join(packageRoot, "tsconfig.json"),
          compilerOptions: {
            paths,
            typeRoots: [
              path.join(packageRoot, "node_modules/@types"),
              path.resolve(packageRoot, "../../node_modules/@types"),
            ],
          },
          include: hostTests.map((file) => path.join(packageRoot, file)),
          exclude: [],
        },
        null,
        2,
      ),
    );
    command = require.resolve("typescript/bin/tsc");
    args = ["--noEmit", "-p", config];
  } else {
    const config = path.join(temp, "vitest.config.mjs");
    fs.writeFileSync(
      config,
      `export default ${JSON.stringify({ root: packageRoot, resolve: { alias }, test: { include: hostTests, env: { OPSX_TEST_SDK_ENTRY: pathToFileURL(alias["@earendil-works/pi-coding-agent"]).href } } })}`,
    );
    command = path.join(
      path.dirname(require.resolve("vitest/package.json")),
      "vitest.mjs",
    );
    args = [
      "run",
      "--config",
      config,
      "--maxWorkers=1",
      ...process.argv.slice(3),
    ];
  }
  const result = spawnSync(process.execPath, [command, ...args], {
    cwd: packageRoot,
    env: childEnv,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  status = result.status ?? 1;
  if (result.signal)
    console.error(`Host peer validator terminated by ${result.signal}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exitCode = status;
