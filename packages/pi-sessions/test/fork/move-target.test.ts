import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  completeMove,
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
  git("init", root);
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
});
