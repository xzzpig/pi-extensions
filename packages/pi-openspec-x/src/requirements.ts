import { stripVTControlCharacters } from "node:util";
import {
  truncateToVisualLines,
  generateDiffString,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { openProjectWritePaths, validateChangeId } from "./change-paths.ts";
import type { registerPlanEntry } from "./plan-entry.ts";
import { MAX_PLAN_FILE_BYTES } from "./plan-revision.ts";

const file = "requirements.md";
type Edit = { oldText: string; newText: string };
function open(project: string, id: string) {
  return openProjectWritePaths(
    project,
    ["openspec", "changes", validateChangeId(id)],
    [file],
    false,
  );
}
export function writeInitialRequirements(
  project: string,
  id: string,
  body: string,
) {
  const paths = open(project, id);
  try {
    paths.replaceAtomic(file, body, MAX_PLAN_FILE_BYTES, true);
  } finally {
    paths.close();
  }
}
export function applyEdits(original: string, edits: Edit[]) {
  const matches = edits
    .map(({ oldText, newText }) => {
      const start = original.indexOf(oldText);
      if (!oldText || start < 0 || original.indexOf(oldText, start + 1) !== -1)
        throw new Error("原文未唯一匹配，请重新读取并提交。");
      return { start, end: start + oldText.length, newText };
    })
    .sort((a, b) => a.start - b.start);
  let output = "",
    offset = 0;
  for (const { start, end, newText } of matches) {
    if (start < offset) throw new Error("编辑范围重叠。");
    output += original.slice(offset, start) + newText;
    offset = end;
  }
  return output + original.slice(offset);
}
export async function confirmRequirements(
  ctx: ExtensionContext,
  id: string,
  body: string,
  original?: string,
) {
  if (
    !ctx.hasUI ||
    !body.trim() ||
    Buffer.byteLength(body) > MAX_PLAN_FILE_BYTES
  )
    throw new Error("需要交互界面及有效的非空需求正文。");
  const preview =
    original === undefined ? body : generateDiffString(original, body).diff;
  const options = ["取消", "提供反馈", "确认写入"];
  const visible = stripVTControlCharacters(preview)
    .replace(/[^\S\n ]/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === "\n" ? ch : "�"));
  const title = `${id}/requirements.md`;
  const choice =
    ctx.mode !== "tui"
      ? await ctx.ui.select(title + "\n" + visible, options)
      : await ctx.ui.custom<string | undefined>(
          (tui, theme, keys, done) => {
            let top = 0,
              last = 0,
              index = 0;
            return {
              invalidate() {},
              handleInput(input) {
                if (keys.matches(input, "tui.select.cancel"))
                  return done(undefined);
                if (keys.matches(input, "tui.select.confirm"))
                  return done(options[index]);
                if (input === "\t") index = (index + 1) % options.length;
                else if (keys.matches(input, "tui.select.up"))
                  top = Math.max(0, top - 1);
                else if (keys.matches(input, "tui.select.down"))
                  top = Math.min(last, top + 1);
                else return;
                tui.requestRender();
              },
              render(width) {
                const rows = truncateToVisualLines(
                  visible,
                  Infinity,
                  width,
                ).visualLines;
                const height = Math.max(1, tui.terminal.rows - 8);
                last = Math.max(0, rows.length - height);
                top = Math.min(top, last);
                const actions = options
                  .map((label, n) =>
                    n === index ? theme.fg("accent", "[" + label + "]") : label,
                  )
                  .join("  ");
                return [
                  ...truncateToVisualLines(title, 1, width).visualLines,
                  ...rows.slice(top, top + height),
                  ...truncateToVisualLines(
                    `↑↓ 滚动 ${top + 1}/${last + 1}  Tab 选择  Enter 确定  Esc 取消\n${actions}`,
                    4,
                    width,
                  ).visualLines,
                ];
              },
            };
          },
          { overlay: true, overlayOptions: { width: "90%", anchor: "center" } },
        );
  if (choice === "确认写入") return;
  const feedback =
    choice === "提供反馈"
      ? await ctx.ui.input("请说明需要修改的内容")
      : undefined;
  return feedback
    ? `未批准，请修改后重提：${feedback}`
    : "已取消，不要重复提交。";
}
export async function updateRequirements(
  ctx: ExtensionContext,
  scope: { project: string; changeId: string; assertCurrent(): void },
  draft: { body?: string; edits?: Edit[] },
  signal?: AbortSignal,
) {
  const { project, changeId } = scope;
  for (;;) {
    signal?.throwIfAborted();
    scope.assertCurrent();
    const source = open(project, changeId);
    let before: string | undefined;
    try {
      before = source.readText(file, MAX_PLAN_FILE_BYTES);
    } finally {
      source.close();
    }
    // A read-only bwrap mount point counts as missing for approval, but
    // remains an existing target for the compare and atomic replacement.
    const original = before === "" ? undefined : before;
    let next: string;
    if (original === undefined) {
      if (!draft.body || draft.edits)
        throw new Error("需求文件缺失或为零字节，首次补录仅提交 body。");
      next = draft.body;
    } else {
      if (draft.body !== undefined || !draft.edits?.length)
        throw new Error("已有需求正文，请重新读取并仅提交局部 edits。");
      next = applyEdits(original, draft.edits);
    }
    if (next === before) return "内容没有变化。";
    const refused = await confirmRequirements(ctx, changeId, next, original);
    if (refused) return refused;
    signal?.throwIfAborted();
    scope.assertCurrent();
    const paths = open(project, changeId);
    try {
      if (paths.readText(file, MAX_PLAN_FILE_BYTES) !== before) continue;
      paths.replaceAtomic(
        file,
        next,
        MAX_PLAN_FILE_BYTES,
        before === undefined,
      );
      return "已按批准文本写入 requirements.md，请同步受影响的规划并重新送审。";
    } finally {
      paths.close();
    }
  }
}
export function registerRequirements(
  pi: ExtensionAPI,
  plan: Pick<ReturnType<typeof registerPlanEntry>, "planning">,
) {
  const parameters = obj({
    body: opt(str()),
    edits: opt(arr(obj({ oldText: str(), newText: str() }))),
  });
  pi.registerTool<typeof parameters, {}>({
    name: "opsx_update_requirements",
    label: "确认需求变更",
    description:
      "仅在当前规划中申请用户确认。文件缺失或为零字节时提交全文 body；已有正文提交 edits，按原文唯一、不重叠的 oldText 局部替换。",
    parameters,
    async execute(_id, { body, edits }, signal, _update, ctx) {
      const scope = plan.planning(ctx, "planning");
      if (!scope) throw new Error("没有活动的规划。");
      const text = await updateRequirements(
        ctx,
        scope,
        { body, edits },
        signal,
      );
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
