import fs from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { cwdDirName, sessionsRoot, sessionIdFromFile } from "../../paths.ts";
import { statePath } from "../../state.ts";
import { assertDistinctSessionRoots } from "../session-catalog.ts";
import {
  isExactManagedParentReference,
  parseRelativeParentKey,
} from "../relative-parent.ts";
import { isSessionName } from "../lite-session-info.ts";
import { targetDirectory } from "./target.ts";

export type Request = {
  source: string;
  family: boolean;
  target: string;
  current: () => { file?: string; id: string };
  expected?: {
    dev: number;
    ino: number;
    realPath?: string;
    size?: number;
    mtimeMs?: number;
    id?: string;
  };
};
export type Header = {
  type: "session";
  id: string;
  cwd: string;
  parentSession?: string | null;
};
export type Member = {
  path: string;
  header: Header;
  start: number;
  end: number;
  parent?: string;
  ambiguous?: boolean;
};
export const stem = (path: string) => path.slice(0, -6);
export const sharedContainers = new Set([
  "subagent-artifacts",
  ".pi-agent-browser-artifacts",
]);
export function privateStem(path: string) {
  const name = basename(path, ".jsonl");
  return (
    name !== "" && name !== "." && name !== ".." && !sharedContainers.has(name)
  );
}
export const inside = (root: string, path: string) =>
  path.startsWith(root + sep);
export const digest = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
export function check(ok: unknown, msg: string): asserts ok {
  if (!ok) throw Error(msg);
}
export function identity(s: fs.Stats) {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
}
export function guarded<T>(
  root: string,
  path: string,
  read: (fd: number) => T,
) {
  check(
    inside(root, path) && fs.realpathSync(path) === path,
    `不安全路径: ${path}`,
  );
  const fd = fs.openSync(
    path,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    check(
      stat.isFile() && fs.realpathSync(`/proc/self/fd/${fd}`) === path,
      `文件身份已变: ${path}`,
    );
    const result = read(fd);
    check(
      identity(fs.fstatSync(fd)) === identity(stat),
      `读取中发生变化: ${path}`,
    );
    return { stat, result };
  } finally {
    fs.closeSync(fd);
  }
}
export function snapshot(root: string, path: string) {
  const { stat, result } = guarded(root, path, (fd) => fs.readFileSync(fd));
  check(stat.nlink === 1, `共享文件: ${path}`);
  return { stamp: identity(stat), hash: digest(result), data: result };
}
// SDK 选择首个可解析的真值；记录字节偏移，避免重编码历史。
function headerAt(fd: number, path: string): Member | undefined {
  const buf = Buffer.alloc(16384);
  let start = 0,
    tail = Buffer.alloc(0);
  while (true) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    const data = Buffer.concat([tail, buf.subarray(0, n)]);
    let offset = 0;
    while (offset < data.length) {
      let end = data.indexOf(10, offset);
      if (end < 0) {
        if (n) break;
        end = data.length;
      }
      const line = data.subarray(offset, end);
      let h;
      try {
        h = JSON.parse(line.toString());
      } catch {
        /* SDK 跳过坏行 */
      }
      if (h) {
        if (h.type !== "session") return;
        check(
          typeof h.id === "string" &&
            /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i.test(h.id) &&
            typeof h.cwd === "string" &&
            (h.parentSession == null ||
              (typeof h.parentSession === "string" &&
                !/\p{Cc}/u.test(h.parentSession) &&
                h.parentSession.trim())),
          `无效会话头: ${path}`,
        );
        return {
          path,
          header: h,
          start,
          end: start + line.length - (line.at(-1) === 13 ? 1 : 0),
        };
      }
      start += line.length + 1;
      offset = end + 1;
    }
    if (!n) throw Error(`无法识别会话头: ${path}`);
    tail = data.subarray(offset);
  }
}
function inventory(root: string, ignore: Set<string>) {
  const files: string[] = [],
    links: string[] = [],
    sessions = new Map<string, Member>();
  function walk(dir: string) {
    for (const name of fs.readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (ignore.has(path)) continue;
      const s = fs.lstatSync(path);
      if (s.isDirectory()) {
        check(fs.realpathSync(path) === path, "目录已变化");
        walk(path);
      } else if (dir !== root && s.isFile()) {
        files.push(path);
        if (!name.endsWith(".jsonl")) continue;
        const m = guarded(root, path, (fd) => headerAt(fd, path)).result;
        if (m) sessions.set(path, m);
      } else if (!s.isFile()) links.push(path);
    }
  }
  walk(root);
  // 仅展开已枚举的活跃树链接，不探测归档或其他外部路径。
  const aliases = new Map<string, string>();
  for (const path of links)
    if (fs.lstatSync(path).isSymbolicLink()) {
      const raw = fs.readlinkSync(path);
      // 只允许目标开头的相对回退；中途回退可能穿过未验证的别名。
      if (
        !raw
          .replace(/^(?:\.\.?\/)+/, "")
          .split(sep)
          .includes("..")
      )
        aliases.set(path, resolve(dirname(path), raw));
    }
  function canonical(file: string, allowFileLink = true) {
    check(
      !file.split(sep).includes(".."),
      `无法安全核实包含 .. 的会话路径: ${file}`,
    );
    let path = resolve(file);
    const visited = new Set<string>();
    while (true) {
      const logical = resolve(sessionsRoot());
      if (inside(logical, path)) path = join(root, relative(logical, path));
      const alias = links.find((link) => path === link || inside(link, path));
      if (!alias) break;
      const dest = aliases.get(alias);
      check(
        dest &&
          !visited.has(alias) &&
          (allowFileLink || alias !== path) &&
          (inside(root, dest) || inside(logical, dest)),
        `不安全链接: ${alias}`,
      );
      visited.add(alias);
      path = join(dest, relative(alias, path));
    }
    if (visited.size) {
      check(sessions.has(path), `无法确认链接归属: ${file}`);
      const a = fs.statSync(file),
        b = fs.statSync(path);
      check(
        a.dev === b.dev && a.ino === b.ino && fs.realpathSync(file) === path,
        "链接已变化",
      );
    }
    return path;
  }
  const byKey = new Map<string, string[]>();
  for (const path of sessions.keys()) {
    const key = parseRelativeParentKey(path)?.key;
    if (key) byKey.set(key, [...(byKey.get(key) ?? []), path]);
  }
  for (const m of sessions.values()) {
    const ref = m.header.parentSession;
    if (!ref) continue;
    const exact = canonical(ref);
    if (sessions.has(exact)) {
      m.parent = exact;
      continue;
    }
    // 受管路径缺失就是缺失，绝不按后两段将其重绑到其他会话。
    if (inside(root, exact) || !isExactManagedParentReference(ref)) continue;
    const candidates = byKey.get(parseRelativeParentKey(ref)?.key ?? "") ?? [];
    if (candidates.length === 1 && dirname(dirname(candidates[0])) === root)
      m.parent = candidates[0];
    else if (candidates.length > 1) {
      m.ambiguous = true;
      for (const p of candidates) sessions.get(p)!.ambiguous = true;
    } else if (links.some((l) => inside(l, exact)))
      throw Error(`无法验证父目录别名: ${ref}`);
  }
  return { sessions, files, links, canonical };
}
export function pending() {
  let raw;
  try {
    raw = fs.readFileSync(statePath(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const state = JSON.parse(raw);
  check(
    state && typeof state === "object" && !Array.isArray(state),
    "归档状态损坏",
  );
  const items = state.pendingArchive ?? {};
  check(typeof items === "object" && !Array.isArray(items), "待归档状态损坏");
  return Object.entries(items).map(([id, v]) => ({
    id,
    path: (v as { path?: string }).path,
  }));
}
export type Seed = { time: string; id: string; names: Map<string, string> };
export function planMove(
  request: Request,
  seed: Seed = {
    time: new Date().toISOString().replace(/[:.]/g, "-"),
    id: randomUUID(),
    names: new Map(),
  },
  ignore = new Set<string>(),
) {
  assertDistinctSessionRoots();
  const root = fs.realpathSync(sessionsRoot()),
    target = targetDirectory(request.target, process.cwd());
  const graph = inventory(root, ignore),
    { sessions, canonical } = graph;
  const source = canonical(request.source, false),
    selected = sessions.get(source);
  check(selected, `会话不可用: ${source}`);
  const s = fs.statSync(source);
  check(
    !request.expected ||
      (s.dev === request.expected.dev &&
        s.ino === request.expected.ino &&
        (request.expected.realPath === undefined ||
          request.expected.realPath === source) &&
        (request.expected.size === undefined ||
          request.expected.size === s.size) &&
        (request.expected.mtimeMs === undefined ||
          request.expected.mtimeMs === s.mtimeMs) &&
        (request.expected.id === undefined ||
          request.expected.id === selected.header.id)),
    "列表已过期",
  );
  let first = selected;
  const seen = new Set<string>();
  while (request.family && first.header.parentSession) {
    check(first.parent && !seen.has(first.path), "缺少父会话或存在循环");
    seen.add(first.path);
    first = sessions.get(first.parent)!;
  }
  const members = [first],
    children: Member[] = [];
  for (const m of members) {
    check(!m.ambiguous, `父引用存在歧义: ${m.path}`);
    for (const c of sessions.values())
      if (c.parent === m.path) {
        if (request.family) members.push(c);
        else children.push(c);
      }
  }
  const host = request.current(),
    current = host.file && canonical(host.file),
    markers = pending();
  // 不探测库外宿主路径（可能指向归档），也不能据此断定是纯历史操作。
  check(!current || inside(root, current), "无法安全绑定活跃库外的当前会话");
  // 已加载的会话可能在预览前被替换为非会话载荷，不能按普通产物清理。
  if (current && graph.files.includes(current)) {
    check(
      sessions.get(current)?.header.id === host.id,
      "当前会话 ID 已变化或无法核实",
    );
    const loaded = fs.statSync(host.file!),
      actual = fs.statSync(current);
    check(
      loaded.dev === actual.dev && loaded.ino === actual.ino,
      "当前会话身份已变化",
    );
  }
  const dir = join(root, cwdDirName(target.dir));
  const mapped = new Map<string, string>();
  const moves = members.map((m) => {
    const { path, header } = m;
    check(
      !markers.some(
        (v) =>
          v.id === header.id ||
          (typeof v.path === "string" && canonical(v.path) === path),
      ),
      `待归档: ${path}`,
    );
    if (path === current) check(host.id === header.id, "当前会话 ID 已变化");
    check(
      [...sessions.values()].filter((x) => x.header.id === header.id).length ===
        1,
      `重复 ID: ${header.id}`,
    );
    const id = request.family ? header.id : seed.id;
    let name = `${seed.time}_${id}.jsonl`;
    if (!isSessionName(name) || sessionIdFromFile(name) !== id) {
      if (!seed.names.has(path)) seed.names.set(path, randomUUID());
      name = `${seed.time}_${seed.names.get(path)}.jsonl`;
    }
    let dest = join(dir, name);
    if (request.family && dirname(dirname(path)) !== root) {
      check(
        m.parent &&
          mapped.has(m.parent) &&
          privateStem(m.parent) &&
          inside(stem(m.parent), path) &&
          ![...sessions.keys()].some(
            (other) =>
              privateStem(other) &&
              inside(stem(m.parent!), other) &&
              inside(stem(other), path),
          ),
        `无法映射嵌套会话: ${path}`,
      );
      dest = join(stem(mapped.get(m.parent)!), relative(stem(m.parent), path));
    }
    mapped.set(path, dest);
    const { hash, stamp, data } = snapshot(root, path);
    check(
      JSON.stringify(JSON.parse(data.subarray(m.start, m.end).toString())) ===
        JSON.stringify(header),
      "会话头已变化",
    );
    const next = { ...header, id, cwd: target.dir };
    if (request.family && m.parent) next.parentSession = mapped.get(m.parent);
    else delete next.parentSession;
    let leaf: string | null | undefined = null;
    if (path === current) {
      for (const line of data.subarray(m.end).toString().split("\n")) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry && entry.type !== "session")
            leaf = typeof entry.id === "string" ? entry.id : undefined;
        } catch {
          leaf = undefined;
        }
      }
    }
    return { ...m, dest, next, hash, stamp, leaf };
  });
  check(
    moves.some((m) => m.header.cwd !== target.dir),
    "已经在目标目录",
  );
  return {
    root,
    graph,
    current,
    markers,
    request,
    seed,
    source,
    target,
    dir,
    moves,
    children,
    active: moves.find((m) => m.path === current)?.dest,
  };
}
export type Plan = ReturnType<typeof planMove>;
export function recheck(plan: Plan, ignore?: Set<string>) {
  const fresh = planMove(plan.request, plan.seed, ignore);
  const key = ({ root, target, moves, children, active }: Plan) =>
    JSON.stringify({ root, target, moves, children, active });
  check(key(plan) === key(fresh), "范围或文件已变化，请重新预览");
  return fresh;
}
