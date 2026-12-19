import { spawn } from "node:child_process";
import { once } from "node:events";
import { isKittyProtocolActive } from "@earendil-works/pi-tui";
import type { Launch } from "./execute.ts";

/** 只有 spawn 事件转移终端所有权；失败后父 Pi 仍须能编辑。 */
export const relaunch: Launch = async (cwd, file) => {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY) throw Error("当前会话迁移需要交互终端");
  const raw = stdin.isRaw,
    kitty = isKittyProtocolActive();
  stdin.pause();
  try {
    stdout.write(
      (kitty ? "\x1b[<u" : "\x1b[>4;0m") + "\x1b[?2004l\x1b[?25h\r\n",
    );
    stdin.setRawMode(false);
    const child = spawn("pi", ["--session", file], { cwd, stdio: "inherit" });
    const exit = new Promise<number>((resolve) =>
      child.once("exit", (code) => resolve(code ?? 1)),
    );
    await once(child, "spawn");
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.removeAllListeners(signal);
      process.on(signal, () => {});
    }
    return async (errors) => {
      if (errors.length)
        process.stderr.write(`迁移清理未完成：\n${errors.join("\n")}\n`);
      process.exit(await exit);
    };
  } catch (error) {
    stdin.setRawMode(raw);
    stdout.write((kitty ? "\x1b[>7u" : "\x1b[>4;2m") + "\x1b[?2004h\x1b[?25l");
    stdin.resume();
    throw error;
  }
};
