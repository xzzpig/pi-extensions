import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createFakeHost } from "./support/extension-harness.ts";
import { activeGoalFiles, removeDir, tempDir } from "./support/fs.ts";

test("compiled create_goal loads the shared diff with only host-provided Pi packages", async () => {
  const root = tempDir("goal-built-diff-");
  const host = Symbol.for("pi-goal-x.host");
  const globals = globalThis as Record<symbol, unknown>;
  const previous = globals[host];
  try {
    const { buildDist } = await import("../scripts/build-dist.mjs" as string);
    const out = path.join(root, "dist");
    await buildDist(out);
    const scope = path.join(root, "node_modules/@xzzpig");
    mkdirSync(scope, { recursive: true });
    symlinkSync(
      path.resolve(import.meta.dirname, "../node_modules/@xzzpig/pi-subagents"),
      path.join(scope, "pi-subagents"),
      "junction",
    );
    globals[host] = {
      "@earendil-works/pi-ai": await import("@earendil-works/pi-ai"),
      "@earendil-works/pi-coding-agent": await import(
        "@earendil-works/pi-coding-agent"
      ),
      "@earendil-works/pi-tui": await import("@earendil-works/pi-tui"),
      typebox: await import("typebox"),
    };
    const h = createFakeHost({ cwd: root, mode: "print", hasUI: false });
    await (await import(path.join(out, "shell.js"))).default(h.pi);
    await h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
    await h.tools
      .get("create_goal")!
      .execute(
        "create",
        { objective: "Check the compiled tool" },
        undefined,
        undefined,
        h.ctx,
      );
    assert.equal(activeGoalFiles(root).length, 1);
  } finally {
    if (previous === undefined) delete globals[host];
    else globals[host] = previous;
    removeDir(root);
  }
});
