import { execFileSync } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";

const main = "$main-worktree";
export function parseMove(args: string) {
  const text = args.trim(),
    family = /^--family(?:\s|$)/.test(text);
  return { family, path: family ? text.slice(8).trimStart() : text };
}
function expand(path: string, cwd: string) {
  return path === "~" || path.startsWith("~/")
    ? resolve(homedir(), "." + path.slice(1))
    : resolve(cwd, path);
}
export function targetDirectory(path: string, cwd: string) {
  if (!path) throw Error("请输入目标目录");
  if (path === main) {
    const [first, status] = execFileSync(
      "git",
      ["worktree", "list", "--porcelain", "-z"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).split("\0");
    if (!first.startsWith("worktree ") || status === "bare")
      throw Error("找不到主工作树");
    path = first.slice(9);
  }
  const dir = realpathSync(expand(path, cwd)),
    { dev, ino } = statSync(dir);
  if (!statSync(dir).isDirectory()) throw Error("目标不是目录");
  return { dir, dev, ino };
}
export function completeMove(text: string, cwd: string) {
  const { family, path } = parseMove(text),
    prefix = family ? "--family " : "";
  const choices = !family && "--family".startsWith(path) ? ["--family "] : [];
  if (main.startsWith(path)) choices.push(prefix + main);
  const i = path.lastIndexOf(sep) + 1,
    base = path.slice(0, i);
  if (path === "~") return [prefix + "~/"];
  try {
    for (const entry of readdirSync(expand(base, cwd), { withFileTypes: true }))
      if (entry.isDirectory() && entry.name.startsWith(path.slice(i)))
        choices.push(prefix + base + entry.name + sep);
  } catch {
    /* 输入中的路径可能尚不存在 */
  }
  return choices;
}
