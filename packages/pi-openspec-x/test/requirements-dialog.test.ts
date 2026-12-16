import {
  StdinBuffer,
  TuiAltScreen,
  type Terminal,
} from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { beforeAll, expect, test, vi } from "vitest";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { RequirementsDialog, previewRows } from "../src/requirements-dialog.ts";
beforeAll(() => initTheme("dark", false));
const theme = {
  fg: (_name: string, s: string) => s,
  bold: (s: string) => s,
} as Theme;
function fixture(body = "正文", original?: string) {
  const terminal = { rows: 20, columns: 90 };
  const tui = { terminal, requestRender: vi.fn() } as unknown as TUI;
  const done = vi.fn();
  const dialog = new RequirementsDialog(
    tui,
    theme,
    "demo/requirements.md",
    body,
    original,
    done,
  );
  dialog.focused = true;
  return { dialog, terminal, done };
}
test("119/120 列切换，保留多块、不等长增删及末尾换行", () => {
  const middle = "相同行\n".repeat(15);
  const before = "原文\n" + middle + "末行";
  const after = "新增\n额外\n" + middle + "新末行\n";
  for (const w of [119, 120]) {
    const rows = previewRows(after, before, w, theme);
    const text = rows.join("\n");
    expect(text.includes("修改前")).toBe(w === 120);
    expect(text.includes("修改后")).toBe(w === 120);
    for (const s of [
      "原文",
      "新增",
      "额外",
      "新末行",
      "No newline",
      "@@ -1",
      "+ ",
      "- ",
    ])
      expect(text).toContain(s);
    expect(rows.every((r) => visibleWidth(r) <= w)).toBe(true);
  }
});
test("边框、短文收缩、长行、重排与短终端", () => {
  const { dialog, terminal } = fixture("中文".repeat(100) + "尾部");
  for (const width of [124, 50, 123]) {
    const rows = dialog.render(width);
    expect(rows.every((r) => visibleWidth(r) === width)).toBe(true);
    expect(rows[0]).toContain("╭");
    expect(rows.at(-1)).toContain("╯");
    expect(rows.length).toBeLessThanOrEqual(18);
  }
  expect(fixture().dialog.render(70).length).toBeLessThan(18);
  terminal.rows = 5;
  expect(dialog.render(50).join("")).toContain("放大终端");
});
test("控制字符不得进入预览，隐藏内容可读", () => {
  const text = previewRows(
    "<!-- 保留 -->\n\x1b[2J中文\x07",
    undefined,
    50,
    theme,
  ).join("");
  expect(text).toContain("保留");
  expect(text).not.toContain("\x1b[2J");
  expect(text).not.toContain("\x07");
});

test("鼠标一次完整点击只选中，滚动和调整大小清除选择授权", () => {
  const { dialog, done } = fixture();
  let width = 80;
  const click = () => {
    const rows = dialog.render(width);
    const y = rows.findIndex((r) => r.includes("确认写入"));
    const x = visibleWidth(rows[y].split("确认写入")[0]);
    for (const type of ["press", "release", "click"] as const)
      dialog.handleMouse({
        type,
        button: "left",
        x,
        y,
        width,
        height: rows.length,
        screenX: x,
        screenY: y,
        ctrl: false,
        alt: false,
        shift: false,
      });
  };
  click();
  expect(done).not.toHaveBeenCalled();
  expect(dialog.render(width).join("")).toContain("再次点击");
  width++;
  click();
  expect(done).not.toHaveBeenCalled();
  dialog.handleMouse({ type: "wheel", wheelDelta: 1 } as Parameters<
    typeof dialog.handleMouse
  >[0]);
  click();
  expect(done).not.toHaveBeenCalled();
  click();
  expect(done).toHaveBeenCalledExactlyOnceWith({ kind: "approve" });
});
test("全文滚动，反馈 Esc 恢复原位置，多行提交不批准", () => {
  const { dialog, done } = fixture(
    Array.from({ length: 55 }, (_, i) => `- 行 ${i}`).join("\n"),
  );
  const render = () => dialog.render(80).join("\n");
  const input = (s: string) => {
    dialog.handleInput(s);
    return render();
  };
  render();
  const page = input("\x1b[6~");
  expect(page).not.toContain("行 0");
  input("\t");
  expect(input("\r")).toContain("返回预览");
  input("A");
  input("\r");
  input("B");
  expect(input("\x1b")).toBe(page);
  expect(done).not.toHaveBeenCalled();
  input("\r");
  input("A");
  input("\r");
  input("B");
  input("\t");
  input("\t");
  input("\r");
  expect(done).toHaveBeenCalledExactlyOnceWith({
    kind: "feedback",
    text: "A\nB",
  });
});
test("默认取消，反向选择和不可见按钮保护", () => {
  const { dialog, terminal, done } = fixture();
  dialog.render(80);
  dialog.handleInput("\r");
  expect(done).toHaveBeenCalledWith({ kind: "cancel" });
  done.mockClear();
  dialog.handleInput("\x1b[Z");
  terminal.rows = 4;
  dialog.render(80);
  dialog.handleInput("\r");
  expect(done).not.toHaveBeenCalled();
  terminal.rows = 20;
  dialog.render(80);
  dialog.handleInput("\r");
  expect(done).toHaveBeenCalledWith({ kind: "approve" });
});

test("嵌套定义和链接保留原文，不影响其他 Markdown 块", () => {
  const body = [
    "# 需求",
    "",
    '> [policy]: https://example.org/rule "必须保留的条款"',
    "",
    "[说明](https://example.org/info)",
    "<!-- 审批说明 -->",
    "",
    "- **重要**",
    "",
    "```ts",
    "type Item<T> = T",
    "```",
  ].join("\n");
  const text = stripVTControlCharacters(
    previewRows(body, undefined, 90, theme).join("\n"),
  );
  for (const part of [
    '[policy]: https://example.org/rule "必须保留的条款"',
    "[说明](https://example.org/info)",
    "审批说明",
    "重要",
    "Item<T>",
  ])
    expect(text).toContain(part);
  expect(text).not.toContain("# 需求");
  expect(text).not.toContain("**重要**");
});
test.each([119, 120])("净宽 %i 时全角空格与普通空格可辨识", (width) => {
  const rendered = previewRows("甲 乙\n", "甲　乙\n", width, theme).join("\n");
  expect(rendered).toContain("<U+3000>");
  expect(rendered).toContain("甲 乙");
});

test("列表内的围栏结束后仍显示注释", () => {
  const text = previewRows(
    "- ```text\n  示例\n  ```\n\n<!-- 必须保留的条款 -->",
    undefined,
    60,
    theme,
  ).join("\n");
  expect(text).toContain("必须保留的条款");
});
test.each([
  ["", ""],
  ["", "\n"],
  ["\n", ""],
  ["\n", "\n"],
])("末尾换行 %j → %j 不打断替换对齐", (oldEnd, newEnd) => {
  const rows = previewRows("新" + newEnd, "旧" + oldEnd, 120, theme);
  expect(rows.some((row) => row.includes("- 旧") && row.includes("+ 新"))).toBe(
    true,
  );
  for (const [side, end] of [oldEnd, newEnd].entries())
    expect(
      rows.some((row) => row.split("│")[side]?.includes("No newline")),
    ).toBe(!end);
});
test("窄屏可滚到超长注释末尾", () => {
  const { dialog } = fixture("<!--" + "a".repeat(3000000) + "END-->");
  dialog.render(18);
  dialog.handleInput("\x1b[F");
  expect(
    dialog
      .render(18)
      .join("")
      .replace(/[^A-Z]/g, ""),
  ).toContain("END");
}, 30000);

test("表头之外的单元格和代码中的注释不丢失", () => {
  const body = [
    "| 项 | 值 |",
    "| --- | --- |",
    "| A | B | 必须保留的条款 |",
    "",
    "```text",
    "<!-- note -->",
    "---",
    "```",
  ].join("\n");
  const text = stripVTControlCharacters(
    previewRows(body, undefined, 80, theme).join("\n"),
  );
  expect(text).toContain("必须保留的条款");
  expect(text).toMatch(/<!-- note -->\s+---/);
});
test("超长 Markdown 列表可滚至末尾", () => {
  const { dialog } = fixture("- " + "a".repeat(3000000) + "END");
  dialog.render(18);
  dialog.handleInput("\x1b[F");
  expect(
    dialog
      .render(18)
      .join("")
      .replace(/[^A-Z]/g, ""),
  ).toContain("END");
}, 30000);
test("反馈提示跟随 Enter 实际行为", () => {
  const { dialog } = fixture();
  dialog.render(90);
  dialog.handleInput("\t");
  dialog.handleInput("\r");
  for (const hint of ["换行", "返回预览", "提交反馈", "换行"]) {
    expect(dialog.render(90).join("")).toContain("Enter " + hint);
    dialog.handleInput("\t");
  }
});
test("缩进代码之间的注释不因围栏误判而丢失", () => {
  const text = previewRows(
    "    ```text\n\n<!-- 必须保留的条款 -->\n\n    ```",
    undefined,
    80,
    theme,
  ).join("\n");
  expect(text).toContain("必须保留的条款");
});
test("18 列滚到底后首次点击同时显示位置与再点提示", () => {
  const { dialog, done } = fixture(
    Array.from({ length: 200 }, () => "<|>").join("\n"),
  );
  dialog.render(18);
  dialog.handleInput("\x1b[F");
  const rows = dialog.render(18);
  const y = rows.findIndex((r) => r.includes("确认写入"));
  dialog.handleMouse({ type: "click", button: "left", x: 4, y } as Parameters<
    typeof dialog.handleMouse
  >[0]);
  const armed = dialog.render(18);
  expect(armed[y]).toContain("确认写入");
  expect(armed.join("")).toMatch(/–200\/200/);
  expect(armed.join("")).toContain("再点执行");
  expect(done).not.toHaveBeenCalled();
});
test("首次反馈重绘前同批输入和粘贴不丢失", () => {
  const { dialog, done } = fixture();
  dialog.render(80);
  for (const input of ["\t", "\r", "A", "\x1b[200~粘贴\n下一行\x1b[201~"])
    dialog.handleInput(input);
  dialog.render(80);
  dialog.handleInput("B");
  dialog.handleInput("\t");
  dialog.handleInput("\t");
  dialog.handleInput("\r");
  expect(done).toHaveBeenCalledExactlyOnceWith({
    kind: "feedback",
    text: "A粘贴\n下一行B",
  });
});
test("Pi 全屏输入分发消费失焦报告后必须重新点击，关闭时解绑", () => {
  const stdinBuffer = new StdinBuffer();
  const terminal = {
    stdinBuffer,
    rows: 20,
    columns: 80,
    start: (onInput: (s: string) => void) => stdinBuffer.on("data", onInput),
    stop: vi.fn(),
    write: vi.fn(),
    hideCursor: vi.fn(),
    showCursor: vi.fn(),
  } as unknown as Terminal;
  const tui = new TuiAltScreen(terminal);
  vi.spyOn(tui, "requestRender").mockImplementation(() => {});
  const done = vi.fn();
  const dialog = new RequirementsDialog(
    tui as unknown as TUI,
    theme,
    "demo/requirements.md",
    "正文",
    undefined,
    done,
  );
  tui.start();
  try {
    const count = stdinBuffer.listenerCount("data");
    tui.setFocus(dialog);
    const rows = dialog.render(80);
    const y = rows.findIndex((row) => row.includes("确认写入"));
    const click = () =>
      dialog.handleMouse({
        type: "click",
        button: "left",
        x: visibleWidth(rows[y].split("确认写入")[0]),
        y,
      } as Parameters<typeof dialog.handleMouse>[0]);
    click();
    expect(dialog.render(80).join("")).toContain("再次点击");
    stdinBuffer.process("\x1b[");
    stdinBuffer.process("O\x1b[I");
    expect(dialog.render(80).join("")).not.toContain("再次点击");
    click();
    expect(done).not.toHaveBeenCalled();
    click();
    expect(done).toHaveBeenCalledExactlyOnceWith({ kind: "approve" });
    dialog.dispose();
    expect(stdinBuffer.listenerCount("data")).toBe(count);
  } finally {
    dialog.dispose();
    tui.stop();
    stdinBuffer.destroy();
  }
});
test.each([false, true])(
  "90→91 列居中浮层仍宽 81，首次点击失效（重绘前点击：%s）",
  (beforePaint) => {
    const { dialog, terminal, done } = fixture();
    const render = () => dialog.render(Math.floor(terminal.columns * 0.9));
    const rows = render();
    const y = rows.findIndex((r) => r.includes("确认写入"));
    const x = visibleWidth(rows[y].split("确认写入")[0]);
    const click = () =>
      dialog.handleMouse({ type: "click", button: "left", x, y } as Parameters<
        typeof dialog.handleMouse
      >[0]);
    click();
    expect(render().join("")).toContain("再次点击");
    terminal.columns = 91;
    if (beforePaint) click();
    expect(render().join("")).not.toContain("再次点击");
    click();
    expect(done).not.toHaveBeenCalled();
    expect(render().join("")).toContain("再次点击");
    click();
    expect(done).toHaveBeenCalledExactlyOnceWith({ kind: "approve" });
  },
);
