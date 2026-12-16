import { expect, onTestFinished, test, vi } from "vitest";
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

function supplement(placeholder: boolean) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-empty-"));
  onTestFinished(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = path.join(project, "openspec/changes/demo/requirements.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (placeholder) fs.writeFileSync(file, "", { mode: 0o444 });
  const scope = { project, changeId: "demo", assertCurrent: vi.fn() };
  const select = vi.fn(async (_title: string) => "确认写入");
  const ctx = {
    hasUI: true,
    ui: { select, input: async () => "请修改" },
  } as unknown as ExtensionContext;
  const body = "# 原文\n第一行\n第二行\n";
  const submit = () => updateRequirements(ctx, scope, { body });
  return { file, select, submit, ctx, scope, body };
}

test.each([false, true])(
  "补录时展示全文并保留批准原文（只读占位：%s）",
  async (placeholder) => {
    const { file, select, submit, ctx, scope, body } = supplement(placeholder);
    await expect(
      updateRequirements(ctx, scope, { body: "" }),
    ).rejects.toThrow();
    select.mockResolvedValueOnce("取消").mockResolvedValueOnce("提供反馈");
    expect(await submit()).toContain("已取消");
    expect(await submit()).toContain("请修改");
    expect(fs.existsSync(file)).toBe(placeholder);
    if (placeholder) expect(fs.statSync(file).size).toBe(0);
    await submit();
    expect(select.mock.calls.map(([title]) => title)).toEqual(
      Array(3).fill("demo/requirements.md\n" + body),
    );
    expect(fs.readFileSync(file, "utf8")).toBe(body);
    fs.writeFileSync(file, "\n");
    await expect(submit()).rejects.toThrow(/edits/);
    expect(fs.readFileSync(file, "utf8")).toBe("\n");
  },
);

test.each([false, true])(
  "占位文件出现或消失必须重新确认（原有占位：%s）",
  async (placeholder) => {
    const { file, select, submit, body } = supplement(placeholder);
    select.mockImplementationOnce(async () => {
      if (placeholder) fs.unlinkSync(file);
      else fs.writeFileSync(file, "", { mode: 0o444 });
      return "确认写入";
    });
    await submit();
    expect(select.mock.calls.map(([title]) => title)).toEqual(
      Array(2).fill("demo/requirements.md\n" + body),
    );
    expect(fs.readFileSync(file, "utf8")).toBe(body);
  },
);

test("外部正文取代占位时不沿用全文批准", async () => {
  const { file, select, submit } = supplement(true);
  select.mockImplementationOnce(async () => {
    fs.writeFileSync(file + ".new", "外部正文");
    fs.renameSync(file + ".new", file);
    return "确认写入";
  });
  await expect(submit()).rejects.toThrow(/重新读取.*edits/);
  expect(select).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(file, "utf8")).toBe("外部正文");
});

test("无交互界面不批准补录", async () => {
  const { ctx, scope, body, file } = supplement(false);
  await expect(
    updateRequirements({ ...ctx, hasUI: false }, scope, { body }),
  ).rejects.toThrow(/交互界面/);
  expect(fs.existsSync(file)).toBe(false);
});
