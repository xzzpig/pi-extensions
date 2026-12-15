import { expect, test, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { updateRequirements, applyEdits } from "../src/requirements.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
test("首次确认、局部编辑和外部变化", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "req-"));
  try {
    const dir = path.join(project, "openspec/changes/demo");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "requirements.md");
    const scope = { project, changeId: "demo", assertCurrent: vi.fn() };
    const select = vi.fn(async (_title: string) => "确认写入");
    const ctx = {
      hasUI: true,
      ui: { select, input: async () => "保留原话" },
    } as unknown as ExtensionContext;
    await updateRequirements(ctx, scope, { body: "甲\n乙\n" });
    await expect(
      updateRequirements(ctx, scope, { body: "替换" }),
    ).rejects.toThrow();
    const edits = [
      { oldText: "甲", newText: "一" },
      { oldText: "乙", newText: "二" },
    ];
    select.mockResolvedValueOnce("取消").mockResolvedValueOnce("提供反馈");
    await updateRequirements(ctx, scope, { edits });
    expect(await updateRequirements(ctx, scope, { edits })).toContain(
      "保留原话",
    );
    expect(fs.readFileSync(file, "utf8")).toBe("甲\n乙\n");
    select.mockImplementationOnce(async () => {
      fs.appendFileSync(file, "外部\n");
      return "确认写入";
    });
    await updateRequirements(ctx, scope, { edits });
    expect(select).toHaveBeenCalledTimes(5);
    expect(select.mock.calls.at(-1)?.[0]).toContain("外部");
    expect(fs.readFileSync(file, "utf8")).toBe("一\n二\n外部\n");
    expect(() => applyEdits("甲甲", edits)).toThrow();
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});
