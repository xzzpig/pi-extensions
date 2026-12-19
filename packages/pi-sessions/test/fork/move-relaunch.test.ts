import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fixture } from "./move-fixture.ts";
import { planMove } from "../../src/fork/move/plan.ts";
import { includeArtifacts } from "../../src/fork/move/artifacts.ts";
import { executeMove } from "../../src/fork/move/execute.ts";
test("历史不启动，历史家族命中当前时等待清理再退出", async (t) => {
  const { source, req, add, target } = fixture(t);
  const file = add("other/c", "c", source);
  const current = () => ({ id: "c", file });
  const p = includeArtifacts(planMove({ ...req, current, family: true }));
  let finished = false;
  await assert.rejects(
    executeMove(p, async () => {
      throw Object.assign(Error("spawn pi ENOENT"), {
        code: "ENOENT",
        syscall: "spawn pi",
      });
    }),
    { message: "找不到 pi 命令，迁移已取消。" },
  );
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.existsSync(p.moves[0].dest));
  await executeMove(p, async (cwd, dest) => {
    assert.equal(cwd, target);
    assert.equal(dest, p.moves[1].dest);
    assert.ok(fs.existsSync(file));
    const exited = Promise.resolve();
    return async () => {
      await exited;
      assert.ok(!fs.existsSync(file));
      finished = true;
    };
  });
  assert.ok(finished);
  const other = add("a/b", "b");
  await executeMove(
    includeArtifacts(planMove({ ...req, source: other })),
    async () => assert.fail(),
  );
});
test("当前路径已替换时两个入口均拒绝", (t) => {
  const { req, add, source, dir } = fixture(t);
  const file = add("other/c", "replacement", source);
  for (const family of [false, true])
    assert.throws(
      () =>
        planMove({
          ...req,
          source: family ? source : file,
          family,
          current: () => ({ file, id: "old" }),
        }),
      /ID/,
    );
  assert.ok(!fs.existsSync(dir) && fs.existsSync(file));
});
for (const alias of [false, true])
  test(`当前文件被替换成产物时禁止历史迁移 alias=${alias}`, async (t) => {
    const { req, source, root, dir, put } = fixture(t);
    const meta = put(
      "real/subagent-artifacts/r_meta.json",
      '{"parentSessionId":"p"}',
    );
    const transcript = put(
      "real/subagent-artifacts/r_transcript.jsonl",
      '{"type":"message"}\n',
    );
    const file = alias ? root + "/real/link.jsonl" : transcript;
    if (alias) fs.symlinkSync(transcript, file);
    let current: string | undefined;
    const prepare = () =>
      includeArtifacts(
        planMove({ ...req, current: () => ({ file: current, id: "old" }) }),
      );
    const p = prepare();
    assert.ok(p.artifacts.some((x) => x.path === transcript));
    current = file;
    assert.throws(prepare);
    await assert.rejects(executeMove(p, async () => assert.fail()));
    assert.ok(
      !fs.existsSync(dir) &&
        [source, meta, transcript].every((f) => fs.existsSync(f)),
    );
  });
