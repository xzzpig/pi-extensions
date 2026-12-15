import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  readPlanRevision,
  POST_DELIVERY_SELF_CHECK,
  PLAN_RUNTIME_START,
  PLAN_RUNTIME_END,
  MAX_PLAN_FILE_BYTES,
} from "../src/plan-revision.ts";
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-revision-"));
  roots.push(root);
  const project = path.join(root, "project"),
    change = path.join(project, "openspec", "changes", "change-a");
  fs.mkdirSync(path.join(change, "specs", "cap"), { recursive: true });
  fs.writeFileSync(path.join(change, "requirements.md"), "confirmed");
  fs.writeFileSync(path.join(change, "proposal.md"), "proposal\n");
  fs.writeFileSync(path.join(change, "design.md"), "design\n");
  fs.writeFileSync(path.join(change, "specs", "cap", "spec.md"), "spec\n");
  const tasks =
    "## Tasks\n- [ ] 1.1 Work <!-- opsx:acceptance=human --> 验证：人工检查\n";
  fs.writeFileSync(path.join(change, "tasks.md"), tasks);
  return {
    root,
    project,
    change,
    tasks,
    hash: () => readPlanRevision(project, "change-a").revisionHash,
  };
}
test("snapshot manifest is deterministic, sorted, immutable and LF normalized", () => {
  const f = fixture();
  const one = readPlanRevision(f.project, "change-a");
  expect(one.files.map((x) => x.path)).toEqual([
    "design.md",
    "proposal.md",
    "requirements.md",
    "specs/cap/spec.md",
    "tasks.md",
  ]);
  expect(Object.isFrozen(one.files)).toBe(true);
  expect(Object.isFrozen(one.files[0])).toBe(true);
  expect(f.hash()).toBe(one.revisionHash);
  for (const file of one.files) {
    const target = path.join(f.change, file.path);
    fs.writeFileSync(
      target,
      fs.readFileSync(target, "utf8").replace(/\n/g, "\r\n"),
    );
  }
  expect(f.hash()).toBe(one.revisionHash);
});
test("delivery self-check is opt-in in the hashed proposal", () => {
  const f = fixture();
  fs.appendFileSync(
    path.join(f.change, "design.md"),
    POST_DELIVERY_SELF_CHECK + "\n",
  );
  expect(
    readPlanRevision(f.project, "change-a").postDeliverySelfCheck,
  ).toBeUndefined();
  const before = f.hash();
  fs.appendFileSync(
    path.join(f.change, "proposal.md"),
    POST_DELIVERY_SELF_CHECK + "\n",
  );
  const reviewed = readPlanRevision(f.project, "change-a");
  expect(reviewed.postDeliverySelfCheck).toBe(true);
  expect(reviewed.revisionHash).not.toBe(before);
});
test("checkbox completion, projection and ledger cannot change the approved revision", () => {
  const f = fixture(),
    before = f.hash();
  fs.writeFileSync(
    path.join(f.change, "tasks.md"),
    f.tasks.replace("[ ]", "[ X ]"),
  );
  fs.writeFileSync(path.join(f.change, "reviews.md"), "ignored projection");
  fs.writeFileSync(
    path.join(f.change, ".opsx-plan-review.jsonl"),
    "ignored ledger",
  );
  expect(f.hash()).toBe(before);
});
test("legacy runtime delimiters cannot hide tasks or verification criteria", () => {
  const f = fixture();
  const before = f.hash();
  const tasks = path.join(f.change, "tasks.md");
  fs.appendFileSync(
    tasks,
    `${PLAN_RUNTIME_START}\n- [ ] 2.1 Do more Verify: check new output\n${PLAN_RUNTIME_END}\n`,
  );
  const reviewed = readPlanRevision(f.project, "change-a", {
    captureTasks: true,
  });
  expect(reviewed.revisionHash).not.toBe(before);
  expect(reviewed.tasksMarkdown).toContain(
    "2.1 Do more Verify: check new output",
  );
  fs.writeFileSync(
    tasks,
    fs
      .readFileSync(tasks, "utf8")
      .replace("check new output", "check a different artifact"),
  );
  expect(f.hash()).not.toBe(reviewed.revisionHash);
});
test("changing a progress checkbox into an invalid marker requires a fresh review", () => {
  const f = fixture();
  const before = f.hash();
  fs.writeFileSync(
    path.join(f.change, "tasks.md"),
    f.tasks.replace("[ ]", "[?]"),
  );
  expect(f.hash()).not.toBe(before);
});
for (const file of [
  "requirements.md",
  "proposal.md",
  "design.md",
  "specs/cap/spec.md",
])
  test(`${file} content is revision bound`, () => {
    const f = fixture(),
      before = f.hash();
    fs.appendFileSync(path.join(f.change, file), "changed");
    expect(f.hash()).not.toBe(before);
  });
test("task title, verification contract, comments and human marker all remain binding", () => {
  const f = fixture(),
    before = f.hash();
  for (const text of [
    f.tasks.replace("Work", "Other work"),
    f.tasks.replace("人工检查", "自动验证"),
    f.tasks.replace("opsx:acceptance=human", "opsx:acceptance=agent"),
    f.tasks + "<!-- user condition -->\n",
  ]) {
    fs.writeFileSync(path.join(f.change, "tasks.md"), text);
    expect(f.hash()).not.toBe(before);
  }
  fs.writeFileSync(
    path.join(f.change, "tasks.md"),
    f.tasks + "- [label](url)\n",
  );
  const linked = f.hash();
  fs.writeFileSync(
    path.join(f.change, "tasks.md"),
    f.tasks + "- [changed](url)\n",
  );
  expect(f.hash()).not.toBe(linked);
});
test("missing required files, empty specs and malformed managed blocks are refused", () => {
  const f = fixture();
  fs.unlinkSync(path.join(f.change, "proposal.md"));
  expect(() => f.hash()).toThrow();
  fs.writeFileSync(path.join(f.change, "proposal.md"), "proposal\n");
  fs.writeFileSync(
    path.join(f.change, "tasks.md"),
    f.tasks + PLAN_RUNTIME_START,
  );
  expect(() => f.hash()).toThrow(/Unclosed/);
  fs.writeFileSync(path.join(f.change, "tasks.md"), f.tasks);
  fs.unlinkSync(path.join(f.change, "specs", "cap", "spec.md"));
  expect(() => f.hash()).toThrow(/specification/);
});
test("artifact and specs directory symlinks are refused even inside the change", () => {
  const f = fixture();
  fs.renameSync(
    path.join(f.change, "design.md"),
    path.join(f.change, "real.md"),
  );
  fs.symlinkSync(
    path.join(f.change, "real.md"),
    path.join(f.change, "design.md"),
  );
  expect(() => f.hash()).toThrow(/link/);
  fs.unlinkSync(path.join(f.change, "design.md"));
  fs.renameSync(
    path.join(f.change, "real.md"),
    path.join(f.change, "design.md"),
  );
  fs.renameSync(
    path.join(f.change, "specs"),
    path.join(f.change, "real-specs"),
  );
  fs.symlinkSync(
    path.join(f.change, "real-specs"),
    path.join(f.change, "specs"),
    "dir",
  );
  expect(() => f.hash()).toThrow(/link/);
});
test("single-file and aggregate byte budgets reject instead of truncating", () => {
  const f = fixture();
  fs.writeFileSync(
    path.join(f.change, "proposal.md"),
    Buffer.alloc(MAX_PLAN_FILE_BYTES + 1, 65),
  );
  expect(() => f.hash()).toThrow(/file budget/);
  fs.writeFileSync(path.join(f.change, "proposal.md"), "proposal");
  for (let i = 0; i < 8; i++)
    fs.writeFileSync(
      path.join(f.change, "specs", "cap", `large-${i}.md`),
      Buffer.alloc(MAX_PLAN_FILE_BYTES, 65),
    );
  expect(() => f.hash()).toThrow(/total text budget/);
});
test("invalid UTF-8 is not silently replaced into an equivalent hash", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.change, "design.md"), Buffer.from([0xff]));
  expect(() => f.hash()).toThrow(/UTF-8/);
});
test("a real file mutation between artifact reads invalidates the whole snapshot", () => {
  const f = fixture();
  const read = fs.readSync;
  let changed = false;
  vi.spyOn(mutableFs, "readSync").mockImplementation((...args) => {
    const result: number = Reflect.apply(read, fs, args);
    if (!changed) {
      changed = true;
      fs.writeFileSync(
        path.join(f.change, "tasks.md"),
        f.tasks + "changed after snapshot\n",
      );
    }
    return result;
  });
  syncBuiltinESMExports();
  expect(() => f.hash()).toThrow(/changed during/);
  expect(changed).toBe(true);
});

test("changing only the declared Bash check invalidates the plan revision", () => {
  const f = fixture();
  const name = path.join(f.change, "tasks.md");
  const first = f.tasks.replace(
    "验证：",
    '<!-- opsx:verify-bash="pnpm test" --> 验证：',
  );
  fs.writeFileSync(name, first);
  const approved = f.hash();
  fs.writeFileSync(name, first.replace("pnpm test", "pnpm test --changed"));
  expect(f.hash()).not.toBe(approved);
});

test("binds real orchestration content to the reviewed version", () => {
  const f = fixture(),
    old = f.hash();
  fs.appendFileSync(
    path.join(f.change, "design.md"),
    "\n## 委托编排\n1.1 串行\n",
  );
  const reviewed = readPlanRevision(f.project, "change-a");
  expect(reviewed.revisionHash).not.toBe(old);
  fs.writeFileSync(
    path.join(f.change, "tasks.md"),
    f.tasks.replace("[ ]", "[x]"),
  );
  expect(f.hash()).toBe(reviewed.revisionHash);
  fs.appendFileSync(
    path.join(f.change, "design.md"),
    "A change to orchestration.\n",
  );
  expect(f.hash()).not.toBe(reviewed.revisionHash);
});
test("需求变更使裁决失效，缺少需求或规格不能送审", () => {
  const f = fixture();
  const old = f.hash();
  const file = path.join(f.change, "requirements.md");
  fs.writeFileSync(file, "changed");
  expect(f.hash()).not.toBe(old);
  fs.unlinkSync(file);
  expect(f.hash).toThrow();
  fs.writeFileSync(file, "again");
  fs.unlinkSync(path.join(f.change, "specs/cap/spec.md"));
  expect(f.hash).toThrow(/specification/);
});

test("零字节占位不是可送审基线，补录后的修改影响版本", () => {
  const f = fixture();
  const file = path.join(f.change, "requirements.md");
  fs.writeFileSync(file, "");
  expect(f.hash).toThrow(/requirements.md.*补录/);
  fs.writeFileSync(file, "已批准");
  const first = f.hash();
  fs.appendFileSync(file, "的修改");
  expect(f.hash()).not.toBe(first);
});
