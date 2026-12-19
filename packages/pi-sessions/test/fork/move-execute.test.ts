import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { basename, join } from "node:path";
import { fixture } from "./move-fixture.ts";
import { planMove, stem } from "../../src/fork/move/plan.ts";
import { includeArtifacts } from "../../src/fork/move/artifacts.ts";
import { executeMove } from "../../src/fork/move/execute.ts";
import { cwdDirName } from "../../src/paths.ts";
import { safeCompanions } from "../../src/fork/companions.ts";
import { isSessionName } from "../../src/fork/lite-session-info.ts";
test("家族保留原位产物与嵌套、前缀和历史字节", async (t) => {
  const { req, target, add, put, source } = fixture(t);
  const slug = cwdDirName(target);
  const parent = add(slug + "/old", "old", undefined, "bad\n", target);
  const shot = put(slug + "/.pi-agent-browser-artifacts/old/shot", "ok");
  add("real/p", "p", parent);
  add("real/p/forks/run/c", "c", source, "bad\n");
  const p = includeArtifacts(planMove({ ...req, family: true }));
  assert.deepEqual(await executeMove(p), []);
  const [a, b, c] = p.moves;
  assert.equal(c.dest, join(stem(b.dest), "forks/run/c.jsonl"));
  assert.equal(fs.readFileSync(shot, "utf8"), "ok");
  assert.equal(
    fs.readFileSync(c.dest, "utf8"),
    `bad\n${JSON.stringify(c.next)}\r\n{"type":"custom","id":"entry"}\n`,
  );
  assert.equal(c.next.parentSession, b.dest);
  assert.equal(b.next.parentSession, a.dest);
  assert.ok(!fs.existsSync(source));
});
for (const id of ["team_a", "team_transcript"])
  test(id, async (t) => {
    const { req, root, dir, add, put, target } = fixture(t);
    const slug = cwdDirName(target);
    add(slug + "/x_a", "a");
    put(slug + "/.pi-agent-browser-artifacts/a/other", "x");
    const source = add("real/renamed", id);
    const p = includeArtifacts(planMove({ ...req, source, family: true }));
    await executeMove(p);
    const [{ dest, next }] = p.moves;
    assert.equal(next.id, id);
    assert.ok(isSessionName(basename(dest)));
    assert.deepEqual(safeCompanions(dir, dest, root), []);
  });
test("冲突、替换、校验失败保留源", async (t) => {
  const { req, source, dir } = fixture(t);
  const p = includeArtifacts(planMove(req));
  fs.mkdirSync(dir);
  const dest = p.moves[0].dest;
  fs.writeFileSync(dest, "exists");
  await assert.rejects(executeMove(p));
  assert.equal(fs.readFileSync(dest, "utf8"), "exists");
  fs.unlinkSync(dest);
  const link = fs.linkSync;
  const mock = t.mock.method(fs, "linkSync", (a: string, b: string) => {
    link(a, b);
    fs.appendFileSync(b, "bad");
  });
  await assert.rejects(executeMove(p), /校验/);
  mock.mock.restore();
  assert.ok(fs.existsSync(source));
  fs.unlinkSync(dest);
  fs.copyFileSync(source, source + ".tmp");
  fs.renameSync(source + ".tmp", source);
  await assert.rejects(executeMove(p));
  assert.ok(!fs.existsSync(dest));
});
test("交接后追加与清理失败保留两侧", async (t) => {
  const { req, source, put } = fixture(t);
  const extra = put("real/p/data", "x");
  const p = includeArtifacts(
    planMove({ ...req, current: () => ({ file: source, id: "p" }) }),
  );
  const errors = await executeMove(p, async () => {
    fs.appendFileSync(source, "new");
    const unlink = fs.unlinkSync;
    t.mock.method(fs, "unlinkSync", (path: string) => {
      if (path === extra) throw Error("EIO");
      unlink(path);
    });
    return async () => {};
  });
  assert.equal(errors.length, 2);
  assert.ok(errors.join().includes(source));
  assert.ok(fs.existsSync(extra));
  assert.ok(fs.existsSync(p.moves[0].dest));
});
test("单条换 UUID，脱离父级", async (t) => {
  const { req, add, source } = fixture(t);
  const child = add("real/c", "c", source);
  const p = includeArtifacts(planMove({ ...req, source: child }));
  await executeMove(p);
  assert.match(p.moves[0].dest, /_[0-9a-f-]{36}\.jsonl$/);
  assert.equal(p.moves[0].next.parentSession, undefined);
});
test("原位成员需要改写时发布前拒绝", async (t) => {
  const { req, source, add, target } = fixture(t);
  const child = add(cwdDirName(target) + "/fixed_c", "c", source, "", target);
  const p = includeArtifacts(
    planMove(
      { ...req, family: true },
      { time: "fixed", id: "unused", names: new Map() },
    ),
  );
  assert.equal(p.moves[1].dest, child);
  await assert.rejects(executeMove(p), /原位/);
  assert.ok(fs.existsSync(source) && !fs.existsSync(p.moves[0].dest));
});
test("保留嵌套文件名时不与无关目录的 ID 冲突", async (t) => {
  const { req, source, add } = fixture(t);
  add("real/p/forks/r/worker_a", "team_a", source);
  const unrelated = add("other/a", "a");
  const p = includeArtifacts(planMove({ ...req, family: true }));
  assert.deepEqual(await executeMove(p), []);
  assert.ok(p.moves[1].dest.endsWith("/forks/r/worker_a.jsonl"));
  assert.ok(fs.existsSync(unrelated));
  assert.equal(p.moves[1].next.id, "team_a");
});
test("映射后产物不能落入目标目录中其他会话的私有 stem", async (t) => {
  const { req, source, add, put, target } = fixture(t);
  const data = put("real/.pi-agent-browser-artifacts/p/child/data", "photo");
  const family = { ...req, family: true };
  const p = includeArtifacts(planMove(family));
  const q = add(
    cwdDirName(target) + "/.pi-agent-browser-artifacts/p/child",
    "q",
  );
  assert.throws(() => includeArtifacts(planMove(family)), /目标产物归属冲突/);
  await assert.rejects(executeMove(p), /目标产物归属冲突/);
  assert.ok(
    fs.existsSync(q) &&
      fs.existsSync(source) &&
      !fs.existsSync(p.moves[0].dest),
  );
  assert.equal(fs.readFileSync(data, "utf8"), "photo");
});
for (const browser of [true, false])
  test(`发布不能认领目标已有的${browser ? "私有数据" : "独立 transcript 会话"}`, async (t) => {
    const { req, target, add, put, source } = fixture(t);
    const dest = cwdDirName(target);
    if (!browser)
      put("real/subagent-artifacts/r_meta.json", '{"parentSessionId":"p"}');
    const prepare = () => includeArtifacts(planMove({ ...req, family: true }));
    const plan = prepare();
    const q = add(
      dest +
        (browser
          ? "/.pi-agent-browser-artifacts/p"
          : "/subagent-artifacts/r_transcript"),
      "q",
    );
    const data = browser
      ? put(dest + "/.pi-agent-browser-artifacts/p/data", "private")
      : q;
    const original = fs.readFileSync(data);
    assert.throws(prepare, /目标产物归属冲突/);
    await assert.rejects(executeMove(plan), /目标产物归属冲突/);
    assert.deepEqual(fs.readFileSync(data), original);
    assert.ok(
      fs.existsSync(q) &&
        fs.existsSync(source) &&
        !fs.existsSync(plan.moves[0].dest),
    );
    assert.ok(!fs.existsSync(join(plan.dir, "subagent-artifacts/r_meta.json")));
  });
for (const browser of [true, false])
  test(`旧文件名尾段不能认领传入的${browser ? "截图" : "run"}`, async (t) => {
    const { req, target, add, put } = fixture(t);
    const source = add("from/x_a", "a");
    const artifact = browser
      ? put("from/.pi-agent-browser-artifacts/a/shot", "data")
      : put("from/subagent-artifacts/r_meta.json", '{"parentSessionId":"a"}');
    const prepare = () =>
      includeArtifacts(planMove({ ...req, source, family: true }));
    const p = prepare();
    const other = add(cwdDirName(target) + "/x_team_a", "team_a");
    assert.throws(prepare, /目标产物归属冲突/);
    await assert.rejects(executeMove(p), /目标产物归属冲突/);
    assert.ok([source, artifact, other].every((f) => fs.existsSync(f)));
    assert.ok(
      !fs.existsSync(p.moves[0].dest) && !fs.existsSync(p.artifacts[0].dest),
    );
  });
