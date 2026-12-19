import fs from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { assertDistinctSessionRoots } from "../session-catalog.ts";
import { beginMutation } from "../mutation-log.ts";
import { publishMutation } from "../mutation-events.ts";
import { check, digest, inside, snapshot } from "./plan.ts";
import { verifyPlan, type Prepared, type Artifact } from "./artifacts.ts";
export type Launch = (
  cwd: string,
  file: string,
) => Promise<(errors: string[]) => Promise<void>>;
type Item = Prepared["moves"][number] | Artifact;
function readSource(root: string, item: Item) {
  const { data, hash, stamp } = snapshot(root, item.path);
  check(hash === item.hash && stamp === item.stamp, `源已变化: ${item.path}`);
  return data;
}
function transform(root: string, item: Item) {
  const data = readSource(root, item);
  if ("next" in item)
    return Buffer.concat([
      data.subarray(0, item.start),
      Buffer.from(JSON.stringify(item.next)),
      data.subarray(item.end),
    ]);
  if (item.parentId)
    return Buffer.from(
      JSON.stringify({
        ...JSON.parse(data.toString()),
        parentSessionId: item.parentId,
      }),
    );
  return data;
}
function ensureDir(root: string, dir: string) {
  check(inside(root, dir), "目标越界");
  let path = root;
  for (const name of relative(root, dir).split(sep)) {
    path = join(path, name);
    if (!fs.existsSync(path)) fs.mkdirSync(path, { mode: 0o700 });
    check(
      fs.realpathSync(path) === path && fs.lstatSync(path).isDirectory(),
      `目录不安全: ${path}`,
    );
  }
}
export async function executeMove(plan: Prepared, launch?: Launch) {
  verifyPlan(plan);
  const { root, dir, target, active } = plan;
  const items: Item[] = [...plan.moves, ...plan.artifacts];
  for (const item of items)
    if (item.path === item.dest)
      check(
        digest(transform(root, item)) === item.hash,
        `原位文件需要改写: ${item.path}`,
      );
  const copies = items.filter((x) => x.path !== x.dest);
  check(new Set(items.map((i) => i.dest)).size === items.length, "目标重复");
  ensureDir(root, dir);
  const stage = fs.mkdtempSync(join(dir, ".move-session-"));
  const mutation = beginMutation(),
    errors: string[] = [];
  const staged = new Map<
    Item,
    { temp: string; hash: string; size: number; ino: number; dev: number }
  >();
  const published = new Set<string>();
  function verify(item: Item, path: string, append = false) {
    const expected = staged.get(item)!;
    const { data } = snapshot(root, path);
    const s = fs.lstatSync(path);
    check(
      s.ino === expected.ino &&
        s.dev === expected.dev &&
        digest(append ? data.subarray(0, expected.size) : data) ===
          expected.hash,
      `校验失败: ${path}`,
    );
  }
  function removeStage() {
    for (const [item, { temp }] of staged)
      if (fs.existsSync(temp)) {
        try {
          verify(item, temp);
          fs.unlinkSync(temp);
        } catch (e) {
          errors.push(`${temp}: ${e}`);
        }
      }
    try {
      fs.rmdirSync(stage);
    } catch (e) {
      errors.push(`${stage}: ${e}`);
    }
  }
  let finish: Awaited<ReturnType<Launch>> | undefined;
  try {
    for (const item of copies) {
      const data = transform(root, item),
        temp = join(stage, String(staged.size));
      fs.writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
      const { ino, dev } = fs.statSync(temp);
      staged.set(item, {
        temp,
        hash: digest(data),
        size: data.length,
        ino,
        dev,
      });
      verify(item, temp);
    }
    verifyPlan(plan, new Set([stage]));
    for (const [item, { temp }] of staged) {
      ensureDir(root, dirname(item.dest));
      fs.linkSync(temp, item.dest);
      published.add(item.dest);
      mutation.recordTouched(item.dest);
      fs.unlinkSync(temp);
      verify(item, item.dest);
    }
    fs.rmdirSync(stage);
    verifyPlan(plan, published);
    for (const item of copies) verify(item, item.dest);
    if (active) {
      check(launch, "无法启动 Pi");
      finish = await launch(target.dir, active);
    }
  } catch (e) {
    for (const item of copies)
      if (published.has(item.dest))
        try {
          verify(item, item.dest);
          fs.unlinkSync(item.dest);
        } catch (error) {
          errors.push(`${item.dest}: ${error}`);
        }
    if (fs.existsSync(stage)) removeStage();
    mutation.markPartial();
    publishMutation(mutation.endMutation());
    const failure = e as NodeJS.ErrnoException;
    const message =
      failure?.code === "ENOENT" &&
      failure.syscall === "spawn pi" &&
      fs.existsSync(target.dir)
        ? "找不到 pi 命令，迁移已取消。"
        : e instanceof Error
          ? e.message
          : String(e);
    throw Error([message, ...errors].join("\n"), { cause: e });
  }
  // 交接后禁止回滚目标；只清理逐项核实的源。
  for (const item of copies) {
    try {
      assertDistinctSessionRoots();
      verify(item, item.dest, item.dest === active);
      readSource(root, item);
      fs.unlinkSync(item.path);
      mutation.recordTouched(item.path);
    } catch (e) {
      errors.push(`${item.path} → ${item.dest}: ${e}`);
    }
  }
  if (errors.length) mutation.markPartial();
  publishMutation(mutation.endMutation());
  if (finish) await finish(errors);
  return errors;
}
