import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  completeMove,
  completeTarget,
  parseMove,
  targetDirectory,
} from "../../src/fork/move/target.ts";
test("目录输入、补全和真实 Git 主工作树", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "main repo"),
    other = join(dir, "linked");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: dir, stdio: "pipe" },
    );
  git("init", "-b", "trunk", root);
  git("-C", root, "commit", "--allow-empty", "-m", "test");
  git("-C", root, "worktree", "add", "--detach", other);
  assert.deepEqual(parseMove(" --family main repo"), {
    family: true,
    path: "main repo",
  });
  assert.equal(parseMove("").path, "");
  assert.deepEqual(completeMove("--family ma", dir), ["--family main repo/"]);
  assert.equal(targetDirectory("~", dir).dir, realpathSync(homedir()));
  assert.deepEqual(
    targetDirectory("$main-worktree", other),
    targetDirectory("../main repo", other),
  );
  assert.throws(() => targetDirectory("missing", dir));
  assert.throws(() => targetDirectory("$main-worktree", dir));
  const main = join(dir, "another tree"),
    feature = join(dir, "other");
  git("-C", root, "worktree", "add", "-b", "main", main);
  git("-C", root, "worktree", "add", "-b", "feature/foo", feature);
  git("-C", root, "branch", "unused");
  mkdirSync(join(root, "$worktree:unused"));
  assert.equal(
    targetDirectory("./$worktree:unused", root).dir,
    realpathSync(join(root, "$worktree:unused")),
  );
  assert.equal(targetDirectory("$main-worktree", main).dir, realpathSync(root));
  assert.equal(
    targetDirectory("$worktree:main", other).dir,
    realpathSync(main),
  );
  assert.equal(
    targetDirectory("$worktree:feature/foo", root).dir,
    realpathSync(feature),
  );
  for (const name of ["", "unused", "linked", "main/sub", "MAIN", "feature"])
    assert.throws(() => targetDirectory("$worktree:" + name, root));
  assert.throws(() => targetDirectory("$worktree:main", dir));
  assert.deepEqual(completeMove("--family $worktree:fe", root), [
    "--family $worktree:feature/foo",
  ]);
  assert.deepEqual(completeTarget("$", root).sort(), [
    "$main-worktree",
    "$worktree:feature/foo",
    "$worktree:main",
    "$worktree:trunk",
  ]);
  assert.deepEqual(completeTarget("$", dir), ["$main-worktree"]);
  const bare = join(dir, "bare");
  git("init", "--bare", bare);
  assert.throws(() => targetDirectory("$main-worktree", bare), /主工作树/);
  git("-C", root, "worktree", "add", "--force", join(dir, "duplicate"), "main");
  assert.throws(() => targetDirectory("$worktree:main", root), /多个/);
  rmSync(feature, { recursive: true });
  assert.deepEqual(completeTarget("$w", root), ["$worktree:trunk"]);
  assert.throws(() => targetDirectory("$worktree:feature/foo", root));
});

test("普通补全不调用 Git，对话框不解析命令参数", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", dir], { stdio: "pipe" });
  const trace = join(dir, "trace");
  const old = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  t.after(() => {
    if (old === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = old;
  });
  for (const input of [
    "",
    "foo",
    "./$worktree:",
    "--family $worktree:fe",
    " $worktree:fe",
  ])
    completeTarget(input, dir);
  completeMove("--family foo", dir);
  assert.ok(!existsSync(trace));
  completeMove("--family $", dir);
  assert.ok(existsSync(trace));
});
