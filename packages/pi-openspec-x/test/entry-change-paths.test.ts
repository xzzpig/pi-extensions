import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { registerPlanEntry } from "../src/plan-entry.ts";

test("the current plan entry rejects unsafe IDs and linked change directories before queuing startup", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-entry-path-"));
  try {
    const project = path.join(root, "project");
    const outside = path.join(root, "outside");
    fs.mkdirSync(project);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep"), "unchanged");
    const sendUserMessage = vi.fn();
    const appendEntry = vi.fn();
    const service = vi.fn();
    const plan = registerPlanEntry(
      { on: vi.fn(), sendUserMessage, appendEntry } as unknown as ExtensionAPI,
      { service },
    );
    const ctx = {
      cwd: project,
      isIdle: () => true,
      sessionManager: {
        getSessionId: () => "fixture",
        getBranch: () => [],
      } as unknown as Parameters<typeof plan.start>[1]["sessionManager"],
    };
    for (const id of [
      "../outside",
      outside,
      "a\\b",
      "a/b",
      "%2e%2e",
      "a\0b",
      "A",
      "a".repeat(129),
    ]) {
      expect(() => plan.start(id, ctx)).toThrow();
    }
    expect(fs.existsSync(path.join(project, "openspec"))).toBe(false);
    fs.symlinkSync(outside, path.join(project, "openspec"), "dir");
    expect(() => plan.start("change-a", ctx)).toThrow();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(appendEntry).not.toHaveBeenCalled();
    expect(service).not.toHaveBeenCalled();
    expect(fs.readdirSync(outside)).toEqual(["keep"]);
    expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe(
      "unchanged",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
