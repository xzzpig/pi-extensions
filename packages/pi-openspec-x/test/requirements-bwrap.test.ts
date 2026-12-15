import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { updateRequirements } from "../src/requirements.ts";

test.skipIf(process.platform !== "linux").each(["command", "exit"])(
  "bwrap %s cleanup removes only the untouched placeholder",
  async (mode) => {
    const project = mkdtempSync(join(tmpdir(), "opsx-bwrap-"));
    onTestFinished(() => rmSync(project, { recursive: true, force: true }));
    const dir = join(project, "openspec/changes/demo");
    mkdirSync(dir, { recursive: true });
    const body = "# 需求\n保留原文。\n";
    execFileSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("./fixtures/requirements-bwrap.mjs", import.meta.url),
        ),
        mode,
        body,
      ],
      { cwd: project, timeout: 15000, stdio: "pipe" },
    );
    expect(existsSync(join(dir, "control"))).toBe(false);
    const file = join(dir, "requirements.md");
    expect(readFileSync(file)).toEqual(Buffer.from(body));
    const ctx = {
      hasUI: true,
      ui: { select: async () => "确认写入" },
    } as unknown as ExtensionContext;
    await updateRequirements(
      ctx,
      { project, changeId: "demo", assertCurrent() {} },
      { edits: [{ oldText: "原文", newText: "正文" }] },
    );
    expect(readFileSync(file, "utf8")).toBe(body.replace("原文", "正文"));
  },
  20000,
);
