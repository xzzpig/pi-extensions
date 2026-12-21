import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { MoveDialog } from "./ui.ts";
import { completeMove, parseMove } from "./target.ts";
import type { Prepared } from "./artifacts.ts";
import { executeMove } from "./execute.ts";
import { relaunch } from "./relaunch.ts";
export async function runMove(ctx: ExtensionCommandContext, plan: Prepared) {
  try {
    if (plan.active && !ctx.isIdle()) throw Error("请等待当前会话空闲");
    const errors = await executeMove(plan, relaunch);
    if (errors.length)
      ctx.ui.notify("迁移清理未完成：\n" + errors.join("\n"), "error");
    else
      ctx.ui.notify(
        `已迁移 ${plan.moves.length} 个会话至 ${plan.target.dir}`,
        "info",
      );
  } catch (e) {
    ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
  }
}
export function registerMove(pi: ExtensionAPI) {
  let cwd: string | undefined;
  pi.on("session_start", (_event, ctx) => {
    cwd = ctx.cwd;
  });
  pi.registerCommand("move-session", {
    description: "迁移当前会话 [--family] [目标目录]",
    getArgumentCompletions: (prefix) =>
      (cwd ? completeMove(prefix, cwd) : []).map((value) => ({
        label: value,
        value,
      })),
    async handler(args, ctx) {
      if (!ctx.hasUI) {
        process.stderr.write(
          "/move-session 需要交互式 Pi 终端确认，未执行迁移。\n",
        );
        return;
      }
      if (ctx.mode !== "tui" || !ctx.sessionManager.getSessionFile()) {
        ctx.ui.notify("迁移需要交互式 Pi 终端确认及持久会话", "error");
        return;
      }
      const { path, family } = parseMove(args);
      const plan = await ctx.ui.custom<Prepared | undefined>(
        (tui, _theme, _kb, done) => {
          const dialog = new MoveDialog(ctx, undefined, done, path, family);
          return {
            render: (w) => dialog.render(w),
            invalidate: () => dialog.invalidate(),
            handleInput: (key) => {
              dialog.handleInput(key);
              tui.requestRender();
            },
          };
        },
      );
      if (plan) await runMove(ctx, plan);
    },
  });
}
