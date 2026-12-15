// Run in a separate Node process so the runtime's real exit handler runs.
import assert from "node:assert/strict";
import { spawn, execSync } from "node:child_process";
import { once } from "node:events";
import { statSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  cleanupBwrapMountPoints,
  wrapCommandWithSandboxLinux,
} from "../../../sandbox-runtime/dist/sandbox/linux-sandbox-utils.js";
import { updateRequirements } from "../../src/requirements.ts";

const [mode, body] = process.argv.slice(2);
const project = process.cwd();
const file = resolve("openspec/changes/demo/requirements.md");
const control = resolve("openspec/changes/demo/control");
const wrap = (command) =>
  wrapCommandWithSandboxLinux({
    command,
    needsNetworkRestriction: false,
    allowAllUnixSockets: true,
    writeConfig: { allowOnly: [project], denyWithinAllow: [file, control] },
  });
assert(!existsSync(file) && !existsSync(control));
const child = spawn(await wrap("echo ready; read -r release"), {
  shell: true,
  stdio: ["pipe", "pipe", "inherit"],
});
const closed = once(child, "close");
try {
  const [ready] = await Promise.race([once(child.stdout, "data"), closed]);
  assert.equal(String(ready).trim(), "ready");
  for (const target of [file, control]) assert.equal(statSync(target).size, 0);
  const ctx = {
    hasUI: true,
    ui: {
      select: async (title) => {
        assert.equal(title, "demo/requirements.md\n" + body);
        return "确认写入";
      },
    },
  };
  await updateRequirements(
    ctx,
    { project, changeId: "demo", assertCurrent() {} },
    { body },
  );
  assert.deepEqual(readFileSync(file), Buffer.from(body));
} finally {
  child.stdin.end("release\n");
}
assert.equal((await closed)[0], 0);
assert(existsSync(control));
if (mode === "command") {
  cleanupBwrapMountPoints();
  assert(!existsSync(control));
  assert.deepEqual(readFileSync(file), Buffer.from(body));
  execSync(
    await wrap(
      "if echo BAD > openspec/changes/demo/requirements.md; then exit 1; fi",
    ),
  );
  cleanupBwrapMountPoints();
}
