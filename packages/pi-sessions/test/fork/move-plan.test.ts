import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { includeArtifacts } from "../../src/fork/move/artifacts.ts";
import { executeMove } from "../../src/fork/move/execute.ts";
import { fixture, traceMoveIO } from "./move-fixture.ts";
import { planMove, recheck } from "../../src/fork/move/plan.ts";
import { statePath } from "../../src/state.ts";
test("跨目录、目录别名、长头、隐藏兄弟及嵌套", (t) => {
  const { root, req, source, add } = fixture(t);
  fs.symlinkSync(join(root, "real"), join(root, "alias"));
  const a = add("other/a", "a", join(root, "alias/p.jsonl"), "{bad}\n");
  add("real/b", "b", source);
  assert.equal(planMove(req).children.length, 2);
  assert.equal(planMove({ ...req, source: a, family: true }).moves.length, 3);
  add("real/p/forks/run/c", "c", source, "{bad}\n", "x".repeat(5000));
  assert.equal(planMove({ ...req, family: true }).moves.length, 4);
});
test("缺父、歧义、非法父及首真值", (t) => {
  const { req, add, source } = fixture(t);
  const file = add("other/a", "a", "/gone");
  assert.throws(() => planMove({ ...req, source: file, family: true }));
  add("x/real/p", "q");
  add("other/a", "a", "/gone/real/p.jsonl");
  assert.throws(() => planMove(req), /歧义/);
  add("other/a", "a", 42);
  assert.throws(() => planMove(req), /无效/);
  add("other/a", "a", source, "true\n");
  assert.equal(planMove(req).children.length, 0);
});
test("待归档路径、不可读及变化", async (t) => {
  const { req, source } = fixture(t);
  const p = includeArtifacts(
    planMove({ ...req, current: () => ({ file: source, id: "p" }) }),
  );
  const raw = JSON.stringify({
    pendingArchive: { matching: { path: source } },
  });
  fs.writeFileSync(statePath(), raw);
  const calls = traceMoveIO(t);
  let started = false;
  const run = () =>
    executeMove(p, async () => {
      started = true;
      return async () => {};
    });
  await assert.rejects(run(), /待归档/);
  assert.equal(fs.readFileSync(statePath(), "utf8"), raw);
  const read = fs.readFileSync;
  for (const code of ["EACCES", "EIO"]) {
    const mock = t.mock.method(
      fs,
      "readFileSync",
      (...args: Parameters<typeof read>) => {
        if (args[0] === statePath()) throw Error(code);
        return read(...args);
      },
    );
    await assert.rejects(run(), new RegExp(code));
    mock.mock.restore();
  }
  assert.equal(started, false);
  assert.ok(!calls.some((x) => /^(link|unlink|mkdir|writeFile)Sync/.test(x)));
  fs.unlinkSync(statePath());
  fs.appendFileSync(source, "changed");
  assert.throws(() => recheck(p));
  assert.throws(() => planMove({ ...req, expected: { dev: 0, ino: 0 } }));
  assert.throws(
    () =>
      planMove({ ...req, current: () => ({ file: source, id: "replaced" }) }),
    /ID/,
  );
});
test("归档隔离及产物目录里的会话", (t) => {
  const { req, root, source, add } = fixture(t);
  process.env.PI_SESSIONS_ARCHIVE_DIR = root;
  const calls = traceMoveIO(t);
  assert.throws(() => planMove(req), /overlap/);
  assert.deepEqual(calls, []);
  process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://fake/bucket";
  add("real/.pi-agent-browser-artifacts/p/child", "child", source);
  assert.equal(planMove(req).children.length, 1);
  assert.throws(() => planMove({ ...req, family: true }), /嵌套/);
});
test("当前文件及待归档路径通过链接绑定到真实家族成员", (t) => {
  const { req, root, source, add } = fixture(t);
  const child = add("real/c", "c", source);
  const link = join(root, "real", "link.jsonl");
  fs.symlinkSync(child, link);
  const request = {
    ...req,
    family: true,
    current: () => ({ file: link, id: "c" }),
  };
  const p = planMove(request);
  assert.equal(p.active, p.moves[1].dest);
  assert.throws(() => planMove({ ...req, source: link }));
  fs.writeFileSync(
    statePath(),
    JSON.stringify({ pendingArchive: { other: { path: link } } }),
  );
  assert.throws(() => recheck(p), /待归档/);
  assert.throws(() => planMove(request), /待归档/);
  fs.unlinkSync(statePath());
  fs.unlinkSync(link);
  fs.symlinkSync(source, link);
  assert.throws(() => recheck(p), /ID/);
});
test("同 inode 改写不能复用列表授权", (t) => {
  const { req, source } = fixture(t);
  const { dev, ino, size, mtimeMs } = fs.statSync(source);
  const expected = { dev, ino, size, mtimeMs, realPath: source, id: "p" };
  fs.writeFileSync(
    source,
    fs.readFileSync(source, "utf8").replace('"id":"p"', '"id":"q"'),
  );
  assert.equal(fs.statSync(source).ino, ino);
  assert.throws(() => planMove({ ...req, expected }), /过期/);
});
test("拒绝库外宿主别名，不能按历史家族绕过交接", (t) => {
  const { req, base, source, add } = fixture(t);
  const child = add("real/c", "c", source);
  const file = join(base, "current.jsonl");
  fs.symlinkSync(child, file);
  let current = child;
  const request = {
    ...req,
    family: true,
    current: () => ({ file: current, id: "c" }),
  };
  const p = planMove(request);
  current = file;
  assert.throws(() => planMove(request), /绑定/);
  assert.throws(() => recheck(p), /绑定/);
});
test("拒绝非法父路径和与最内层 stem 矛盾的父链", (t) => {
  const { req, source, add } = fixture(t);
  add("real/p/forks/r/c", "c", "bad\0/real/p.jsonl");
  assert.throws(() => planMove(req), /无效/);
  add("real/p/forks/r/c", "c", source);
  add("real/p/forks/r/c/forks/s/g", "g", source);
  assert.throws(() => planMove({ ...req, family: true }), /嵌套/);
});
test("缺失的受管嵌套引用不能按尾段重绑到无关父会话", (t) => {
  const { req, root, add } = fixture(t);
  const child = add(
    "real/b_child",
    "child",
    join(root, "other", "real", "p.jsonl"),
  );
  assert.deepEqual(planMove(req).children, []);
  assert.equal(planMove({ ...req, family: true }).moves.length, 1);
  assert.throws(
    () => planMove({ ...req, source: child, family: true }),
    /缺少父/,
  );
  add("real/b_child", "child", "/foreign/real/p.jsonl");
  assert.equal(planMove(req).children.length, 1);
});
test("别名后回退不能误绑父级或绕过待归档保护", async (t) => {
  const { req, root, source, add, dir } = fixture(t);
  const other = add("other/p", "other");
  fs.mkdirSync(join(root, "other/subdir"));
  fs.symlinkSync(join(root, "other/subdir"), join(root, "real/alias"));
  const ref = root + "/real/alias/../p.jsonl";
  assert.equal(fs.statSync(ref).ino, fs.statSync(other).ino);
  const request = {
    ...req,
    source: other,
    current: () => ({ file: other, id: "other" }),
  };
  const plan = includeArtifacts(planMove(request));
  fs.writeFileSync(
    statePath(),
    JSON.stringify({ pendingArchive: { key: { path: ref } } }),
  );
  assert.throws(() => planMove(request), /无法安全核实/);
  await assert.rejects(
    executeMove(plan, async () => assert.fail()),
    /无法安全核实/,
  );
  assert.ok(
    !fs.existsSync(dir) && fs.existsSync(other) && fs.existsSync(source),
  );
  fs.unlinkSync(statePath());
  add("real/c", "c", ref);
  assert.throws(() => planMove({ ...req, family: true }), /无法安全核实/);
});
