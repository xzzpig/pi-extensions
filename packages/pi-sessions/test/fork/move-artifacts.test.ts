import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./move-fixture.ts";
import { planMove } from "../../src/fork/move/plan.ts";
import { includeArtifacts } from "../../src/fork/move/artifacts.ts";
test("产物按完整 ID，不夹带会话", (t) => {
  const { req, add, put } = fixture(t);
  const source = add("real/renamed", "team_a");
  add("real/x_a", "a");
  const browser = "real/.pi-agent-browser-artifacts/";
  put(browser + "a/other", "x");
  put(browser + "team_a/screen", "s");
  add(browser + "team_a/child", "c", source);
  add("real/renamed/run/child", "d", source);
  const left = put("real/renamed/run/unknown", "x");
  put("real/subagent-artifacts/r_meta.json", '{"parentSessionId":"team_a"}');
  put("real/subagent-artifacts/r_output.md", "out");
  const p = includeArtifacts(planMove({ ...req, source }));
  assert.deepEqual(p.left, [left]);
  assert.equal(p.artifacts.length, 3);
  assert.equal(p.children.length, 2);
  assert.ok(p.artifacts[0].dest.includes(p.seed.id));
  assert.equal(p.artifacts[1].parentId, p.seed.id);
});
test("未选嵌套子项产物和伪造的 run 成员留原位", (t) => {
  const { req, source, put, add } = fixture(t);
  const browser = "real/.pi-agent-browser-artifacts/p/";
  add(browser + "child", "c", source);
  const paths = [
    put(browser + "child/data", "private"),
    put(browser + "r_transcript.jsonl", '{"type":"message"}'),
    put("real/subagent-artifacts/r", "unrelated"),
  ];
  put("real/subagent-artifacts/r_meta.json", '{"parentSessionId":"p"}');
  const p = includeArtifacts(planMove(req));
  assert.deepEqual(p.left, paths);
  assert.ok(paths.every((path) => p.reasons[path]));
  assert.equal(p.artifacts.length, 1);
});
test("单独迁移嵌套会话时按其自身 ID 搬走截图及 run 组", async (t) => {
  const { req, source, put, add } = fixture(t);
  const dir = "real/p/forks/r/";
  const child = add(dir + "c", "c", source);
  put(dir + ".pi-agent-browser-artifacts/c/shot", "shot");
  put(dir + "subagent-artifacts/r_meta.json", '{"parentSessionId":"c"}');
  put(dir + "subagent-artifacts/r_output.md", "out");
  const p = includeArtifacts(planMove({ ...req, source: child }));
  assert.equal(p.artifacts.length, 3);
  assert.ok(p.artifacts[0].dest.endsWith("/" + p.seed.id + "/shot"));
  assert.equal(p.artifacts[1].parentId, p.seed.id);
});
test("浏览器目录中的会话独立迁移私有 stem，外层父项不能带走它", async (t) => {
  const { source, req, add, put } = fixture(t);
  const base = "real/.pi-agent-browser-artifacts/p/child";
  const file = add(base, "child", source);
  const data = put(base + "/data", "child data");
  const parent = includeArtifacts(planMove(req));
  assert.ok(parent.left.includes(data));
  const child = includeArtifacts(
    planMove({ ...req, source: file, current: () => ({ file, id: "child" }) }),
  );
  assert.equal(child.artifacts[0].path, data);
  assert.equal(
    child.artifacts[0].dest,
    child.moves[0].dest.slice(0, -6) + "/data",
  );
  const { executeMove } = await import("../../src/fork/move/execute.ts");
  const fs = await import("node:fs");
  assert.deepEqual(await executeMove(child, async () => async () => {}), []);
  assert.equal(fs.readFileSync(child.artifacts[0].dest, "utf8"), "child data");
  assert.ok(fs.existsSync(source) && !fs.existsSync(data));
});
for (const name of ["subagent-artifacts", ".pi-agent-browser-artifacts"])
  for (const selected of ["renamed", "q"])
    test(`共享容器 ${name} 同名会话不获得其他会话的产物：${selected}`, async (t) => {
      const { req, put, add } = fixture(t);
      const renamed = add("real/" + name, "renamed");
      const q = add("real/q", "q");
      const fs = await import("node:fs");
      const { executeMove } = await import("../../src/fork/move/execute.ts");
      const sources = new Map<string, string[]>();
      for (const id of ["renamed", "q"])
        sources.set(id, [
          put(`real/.pi-agent-browser-artifacts/${id}/shot`, id),
          put(
            `real/subagent-artifacts/${id}_meta.json`,
            JSON.stringify({ parentSessionId: id }),
          ),
          put(`real/subagent-artifacts/${id}_output.md`, id),
        ]);
      const p = includeArtifacts(
        planMove({ ...req, source: selected === "q" ? q : renamed }),
      );
      assert.deepEqual(
        p.artifacts.map((x) => x.path),
        sources.get(selected),
      );
      assert.deepEqual(await executeMove(p), []);
      for (const [id, paths] of sources)
        for (const path of paths)
          assert.equal(fs.existsSync(path), id !== selected);
      assert.equal(fs.readFileSync(p.artifacts[0].dest, "utf8"), selected);
      assert.equal(
        JSON.parse(fs.readFileSync(p.artifacts[1].dest, "utf8"))
          .parentSessionId,
        p.seed.id,
      );
    });
test("共享容器链接留置并逐项说明，不遍历链接", async (t) => {
  const { req, root, base } = fixture(t);
  const fs = await import("node:fs");
  const links = [".pi-agent-browser-artifacts", "subagent-artifacts"].map(
    (name) => `${root}/real/${name}`,
  );
  for (const link of links) fs.symlinkSync(base, link);
  const p = includeArtifacts(planMove(req));
  assert.deepEqual(p.left, links);
  assert.ok(
    links.every(
      (link) =>
        p.reasons[link].includes("链接") && fs.lstatSync(link).isSymbolicLink(),
    ),
  );
});
test("浏览器目录中的 ID 是数据而非容器名", async (t) => {
  const { req, add, put } = fixture(t);
  const source = add("real/test", "subagent-artifacts");
  const shot = put(
    "real/.pi-agent-browser-artifacts/subagent-artifacts/shot.png",
    "photo",
  );
  const p = includeArtifacts(planMove({ ...req, source }));
  assert.equal(p.artifacts[0].path, shot);
  const { executeMove } = await import("../../src/fork/move/execute.ts");
  assert.deepEqual(await executeMove(p), []);
  const fs = await import("node:fs");
  assert.equal(
    fs.readFileSync(
      `${p.dir}/.pi-agent-browser-artifacts/${p.seed.id}/shot.png`,
      "utf8",
    ),
    "photo",
  );
});
for (const owner of ["p", "q"])
  test(`同一浏览器目录与私有目录重合，迁移 ${owner} 不删除共享截图`, async (t) => {
    const { req, add, put } = fixture(t);
    const q = add("real/.pi-agent-browser-artifacts/p", "q");
    const shot = put("real/.pi-agent-browser-artifacts/p/shot.png", "photo");
    const p = includeArtifacts(
      planMove({ ...req, source: owner === "p" ? req.source : q }),
    );
    assert.match(p.reasons[shot], /重合/);
    assert.equal(p.artifacts.length, 0);
    const { executeMove } = await import("../../src/fork/move/execute.ts");
    assert.deepEqual(await executeMove(p), []);
    const fs = await import("node:fs");
    assert.equal(fs.readFileSync(shot, "utf8"), "photo");
  });
