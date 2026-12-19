import { basename, dirname, join, relative } from "node:path";
import {
  privateStem,
  sharedContainers,
  inside,
  snapshot,
  stem,
  type Plan,
  check,
  recheck,
} from "./plan.ts";
import { parseMetadataParent } from "../companions.ts";
import { sessionIdFromFile } from "../../paths.ts";
export type Artifact = {
  path: string;
  dest: string;
  stamp: string;
  hash: string;
  parentId?: string;
};
export function includeArtifacts(plan: Plan) {
  const {
    root,
    graph: { files, links, sessions },
    moves,
  } = plan;
  const artifacts: Artifact[] = [],
    left: string[] = [];
  const reasons: Record<string, string> = {};
  function leave(path: string, reason: string) {
    left.push(path);
    reasons[path] = reason;
  }
  const owners = [...sessions.values()].sort(
    (a, b) => b.path.length - a.path.length,
  );

  const indexes = new Map(moves.map((m) => [m.path, m]));
  const runs = new Map<string, string>();
  for (const path of files)
    if (
      basename(dirname(path)) === "subagent-artifacts" &&
      path.endsWith("_meta.json") &&
      !sessions.has(path)
    ) {
      try {
        const id = parseMetadataParent(snapshot(root, path).data);
        if (id) runs.set(path.slice(0, -10), id);
      } catch {
        /* 不明归属留原位 */
      }
    }
  for (const m of moves) {
    const suffix = sessionIdFromFile(m.dest);
    if (plan.seed.names.get(m.path) === suffix && dirname(m.dest) === plan.dir)
      check(
        !owners.some(
          (x) => dirname(x.path) === plan.dir && x.header.id === suffix,
        ) &&
          !moves.some(
            (x) => dirname(x.dest) === plan.dir && x.next.id === suffix,
          ) &&
          ![...runs].some(
            ([run, id]) => dirname(dirname(run)) === plan.dir && id === suffix,
          ) &&
          !files.some((p) =>
            inside(
              join(dirname(m.dest), ".pi-agent-browser-artifacts", suffix),
              p,
            ),
          ),
        "替代文件名冲突",
      );
  }
  // 按实际所有者登记目录，ID 和任意下级文件名均不是容器标记。
  type Claim = { owner: string; kind: "private" | "browser" };
  function ownership(rows: { path: string; header: { id: string } }[]) {
    const claims = new Map<string, Claim[]>();
    const containers = new Map<string, Set<string>>();
    function claim(base: string, value: Claim) {
      const group = claims.get(base) ?? [];
      group.push(value);
      claims.set(base, group);
    }
    for (const { path, header } of rows) {
      if (privateStem(path))
        claim(stem(path), { owner: path, kind: "private" });
      claim(join(dirname(path), ".pi-agent-browser-artifacts", header.id), {
        owner: path,
        kind: "browser",
      });
      for (const name of sharedContainers) {
        const dir = join(dirname(path), name);
        const group = containers.get(dir) ?? new Set();
        group.add(path);
        containers.set(dir, group);
      }
    }
    return (file: string) => {
      let base = file;
      while (base !== root && !claims.has(base) && !containers.has(base))
        base = dirname(base);
      return {
        base,
        candidates: claims.get(base) ?? [],
        shared: containers.get(base),
      };
    };
  }
  const before = ownership(owners);
  const projectedOwners = owners.map((owner) => {
    const move = indexes.get(owner.path);
    return move ? { path: move.dest, header: move.next } : owner;
  });
  const after = ownership(projectedOwners);
  // 旧归档/删除按文件名尾段认领截图和 run，不能让未选中行获得新产物。
  const legacyIds = new Map<string, Set<string>>();
  for (const { path } of projectedOwners) {
    const key = join(
      dirname(path),
      ".pi-agent-browser-artifacts",
      sessionIdFromFile(path),
    );
    const group = legacyIds.get(key) ?? new Set<string>();
    group.add(path);
    legacyIds.set(key, group);
  }
  function checkLegacyOwner(move: Plan["moves"][number]) {
    const key = join(
      dirname(move.dest),
      ".pi-agent-browser-artifacts",
      move.next.id,
    );
    for (const claimant of legacyIds.get(key) ?? [])
      check(claimant === move.dest, `目标产物归属冲突: ${claimant}`);
  }
  // 发布会新增下游归档/删除的认领范围。即使没有传入产物，也不得接管目标端原有内容。
  const holdings = [...files, ...links];
  const occupied = (base: string) =>
    holdings.some((p) => p === base || inside(base, p));
  const runSuffixes = [
    "_input.md",
    "_output.md",
    "_meta.json",
    "_transcript.jsonl",
  ];
  function requireEmptyRun(prefix: string) {
    for (const suffix of runSuffixes)
      check(!occupied(prefix + suffix), `目标产物归属冲突: ${prefix + suffix}`);
  }
  for (const move of moves) {
    if (privateStem(move.dest) && move.dest !== move.path)
      check(!occupied(stem(move.dest)), `目标产物归属冲突: ${stem(move.dest)}`);
    const dir = dirname(move.dest);
    for (const id of new Set([move.next.id, sessionIdFromFile(move.dest)])) {
      if (dir === dirname(move.path) && id === move.header.id) continue;
      const browser = join(dir, ".pi-agent-browser-artifacts", id);
      check(!occupied(browser), `目标产物归属冲突: ${browser}`);
      for (const [run, parent] of runs)
        if (parent === id && dirname(dirname(run)) === dir)
          requireEmptyRun(run);
    }
  }
  for (const path of holdings) {
    if (sessions.has(path)) continue;
    let dest: string | undefined,
      parentId: string | undefined,
      verifiedRun = false;
    const { base, candidates, shared } = before(path);
    if (base === root) continue;
    let mappedOwner: string | undefined;
    const relevant =
      candidates.some((c) => indexes.has(c.owner)) ||
      [...(shared ?? [])].some((p) => indexes.has(p));
    if (!relevant) {
      if (
        moves.some(
          (m) =>
            (privateStem(m.path) && inside(stem(m.path), path)) ||
            inside(
              join(dirname(m.path), ".pi-agent-browser-artifacts", m.header.id),
              path,
            ),
        )
      )
        leave(path, "属于未选会话");
      continue;
    }
    if (links.includes(path) || path === base) {
      leave(path, "链接或特殊容器，无法验证归属");
      continue;
    }
    if (candidates.length > 1 || (shared && candidates.length)) {
      leave(path, "多个归属目录重合，无法唯一确认");
      continue;
    }
    if (shared) {
      const run = path.replace(
        /_(input\.md|output\.md|meta\.json|transcript\.jsonl)$/,
        "",
      );
      const id =
        basename(base) === "subagent-artifacts" &&
        dirname(path) === base &&
        run !== path
          ? runs.get(run)
          : undefined;
      const matches = owners.filter(
        (o) => shared.has(o.path) && o.header.id === id,
      );
      if (matches.length !== 1) {
        leave(path, "共享目录中无唯一可验证的归属");
        continue;
      }
      const m = indexes.get(matches[0].path);
      if (!m) continue;
      mappedOwner = m.dest;
      checkLegacyOwner(m);
      verifiedRun = true;
      dest = join(dirname(m.dest), "subagent-artifacts", basename(path));
      if (dest !== path) requireEmptyRun(join(dirname(dest), basename(run)));
      if (path.endsWith("_meta.json") && m.next.id !== id) parentId = m.next.id;
    } else {
      const { owner, kind } = candidates[0];
      const m = indexes.get(owner)!;
      if (kind === "browser") checkLegacyOwner(m);
      mappedOwner = m.dest;
      const nested = owners.some(
        (x) =>
          inside(base, x.path) &&
          dirname(x.path) !== base &&
          inside(dirname(x.path), path) &&
          !indexes.has(x.path),
      );
      if (!nested) {
        const next =
          kind === "private"
            ? stem(m.dest)
            : join(dirname(m.dest), ".pi-agent-browser-artifacts", m.next.id);
        dest = join(next, relative(base, path));
      }
    }
    if (
      !dest ||
      links.includes(path) ||
      (path.endsWith(".jsonl") && !verifiedRun)
    ) {
      leave(
        path,
        links.includes(path) ? "链接或特殊文件" : "归属不明或无法拆分",
      );
      continue;
    }
    const projected = after(dest);
    const [claim] = projected.candidates;
    check(
      mappedOwner &&
        projected.base !== dest &&
        (verifiedRun
          ? projected.shared?.has(mappedOwner) &&
            !claim &&
            dirname(dest) === projected.base
          : !projected.shared &&
            projected.candidates.length === 1 &&
            claim.owner === mappedOwner &&
            claim.kind === candidates[0].kind),
      `目标产物归属冲突: ${path} → ${dest}`,
    );
    try {
      const { stamp, hash } = snapshot(root, path);
      artifacts.push({ path, dest, parentId, stamp, hash });
    } catch {
      leave(path, "共享或无法安全读取");
    }
  }
  for (const item of artifacts) {
    check(
      item.path !== plan.current && item.dest !== plan.current,
      `产物与当前会话冲突: ${item.path}`,
    );
    check(
      !plan.markers.some(
        (v) =>
          typeof v.path === "string" &&
          plan.graph.canonical(v.path) === item.path,
      ),
      `产物与待归档会话冲突: ${item.path}`,
    );
  }
  return { ...plan, artifacts, left, reasons };
}
export type Prepared = ReturnType<typeof includeArtifacts>;
export function verifyPlan(plan: Prepared, ignore?: Set<string>) {
  const fresh = includeArtifacts(recheck(plan, ignore));
  check(
    JSON.stringify([fresh.artifacts, fresh.left]) ===
      JSON.stringify([plan.artifacts, plan.left]),
    "产物已变化，请重新预览",
  );
}
