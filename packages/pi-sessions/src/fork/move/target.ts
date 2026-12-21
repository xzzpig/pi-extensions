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
const selector = "$worktree:";
const local = "branch refs/heads/";
function worktrees(cwd: string) {
  const output = execFileSync(
    "git",
    ["worktree", "list", "--porcelain", "-z"],
    { cwd, encoding: "utf8", stdio: "pipe" },
  );
  const branches = new Map<string, string[]>();
  let primary: string | undefined;
  for (const [index, record] of output.split("\0\0").entries()) {
    if (!record) continue;
    const [header, ...fields] = record.split("\0");
    if (!header.startsWith("worktree ")) throw Error("无法解析 Git 工作树");
    if (fields.includes("bare")) continue;
    const dir = header.slice(9);
    if (index === 0) primary = dir;
    const name = fields
      .find((field) => field.startsWith(local))
      ?.slice(local.length);
    if (name && !fields.includes("detached")) {
      const matches = branches.get(name) ?? [];
      matches.push(dir);
      branches.set(name, matches);
    }
  }
  return { primary, branches };
}
export function targetDirectory(path: string, cwd: string) {
  if (!path) throw Error("请输入目标目录");
  if (path === main) {
    const { primary } = worktrees(cwd);
    if (!primary) throw Error("找不到主工作树");
    path = primary;
  } else if (path.startsWith(selector)) {
    const branch = path.slice(selector.length);
    if (!branch) throw Error("请输入工作树分支名");
    const matches = worktrees(cwd).branches.get(branch);
    if (!matches) throw Error(`找不到检出分支 ${branch} 的工作树`);
    if (matches.length !== 1) throw Error(`多个工作树检出了分支 ${branch}`);
    path = matches[0];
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
  return choices.concat(
    completeTarget(path, cwd).map((value) => prefix + value),
  );
}
export function completeTarget(path: string, cwd: string) {
  const choices = main.startsWith(path) ? [main] : [];
  if (path && (selector.startsWith(path) || path.startsWith(selector))) {
    try {
      for (const [name, dirs] of worktrees(cwd).branches) {
        const value = selector + name;
        if (dirs.length !== 1 || !value.startsWith(path)) continue;
        try {
          if (statSync(dirs[0]).isDirectory()) choices.push(value);
        } catch {
          /* stale worktree */
        }
      }
    } catch {
      /* Git unavailable; report on submission */
    }
    if (path.startsWith(selector)) return choices;
  }
  const i = path.lastIndexOf(sep) + 1,
    base = path.slice(0, i);
  if (path === "~") return ["~/"];
  try {
    for (const entry of readdirSync(expand(base, cwd), {
      withFileTypes: true,
    })) {
      const value = base + entry.name + sep;
      if (
        entry.isDirectory() &&
        entry.name.startsWith(path.slice(i)) &&
        !value.startsWith(selector)
      )
        choices.push(value);
    }
  } catch {
    /* 输入中的路径可能尚不存在 */
  }
  return choices;
}
