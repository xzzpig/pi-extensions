import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, test } from "vitest";
import { resolveChangePaths, validateChangeId } from "../src/change-paths.ts";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-paths-"));
  roots.push(root);
  const project = path.join(root, "project");
  const change = path.join(project, "openspec", "changes", "change-a");
  fs.mkdirSync(change, { recursive: true });
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "tasks.md"), "outside unchanged");
  fs.writeFileSync(path.join(change, "tasks.md"), "inside tasks");
  return { root, project, change, outside };
}
test("ID grammar rejects traversal, encoded and platform-specific escapes", () => {
  for (const id of [
    "",
    ".",
    "..",
    "../x",
    "/tmp/x",
    "C:\\escape",
    "a/b",
    "a\\b",
    "a\0b",
    " a",
    "a ",
    "A",
    "a--b",
    "a-",
    "%2e%2e",
    "a%2fb",
    "a".repeat(129),
  ])
    expect(() => validateChangeId(id)).toThrow();
  for (const id of ["a", "a1-b2", "a".repeat(128)])
    expect(validateChangeId(id)).toBe(id);
});
test("resolve and bounded read have no creation side effects", () => {
  const f = fixture();
  const paths = resolveChangePaths(f.project, "change-a");
  expect(paths.readText("tasks.md")).toBe("inside tasks");
  expect(() => paths.readText("tasks.md", 2)).toThrow(/budget/);
  expect(fs.readdirSync(f.change)).toEqual(["tasks.md"]);
  const missing = resolveChangePaths(f.project, "missing-change");
  expect(missing.directory).toBe(
    path.join(f.project, "openspec", "changes", "missing-change"),
  );
  expect(fs.existsSync(missing.directory)).toBe(false);
});
for (const part of ["project", "openspec", "changes", "change"] as const)
  test(`${part} symlink is rejected without touching outside files`, () => {
    const f = fixture();
    const target =
      part === "project"
        ? f.project
        : part === "openspec"
          ? path.join(f.project, "openspec")
          : part === "changes"
            ? path.join(f.project, "openspec", "changes")
            : f.change;
    fs.renameSync(target, target + "-original");
    fs.symlinkSync(f.outside, target, "dir");
    expect(() => resolveChangePaths(f.project, "change-a")).toThrow();
    expect(fs.readdirSync(f.outside)).toEqual(["tasks.md"]);
    expect(fs.readFileSync(path.join(f.outside, "tasks.md"), "utf8")).toBe(
      "outside unchanged",
    );
  });
test("even in-root directory and target symlinks are refused", () => {
  const f = fixture();
  const paths = resolveChangePaths(f.project, "change-a");
  fs.symlinkSync(
    path.join(f.outside, "tasks.md"),
    path.join(f.change, "linked.md"),
  );
  expect(() => paths.readText("linked.md")).toThrow(/non-link/);
  fs.mkdirSync(path.join(f.change, "real"));
  fs.symlinkSync(
    path.join(f.change, "real"),
    path.join(f.change, "specs"),
    "dir",
  );
  expect(() => paths.file("specs/spec.md")).toThrow(/link/);
});
test("directory replacement after resolution invalidates the lease", () => {
  const f = fixture();
  const paths = resolveChangePaths(f.project, "change-a");
  fs.renameSync(f.change, f.change + "-old");
  fs.mkdirSync(f.change);
  fs.writeFileSync(path.join(f.change, "tasks.md"), "replacement");
  expect(() => paths.readText("tasks.md")).toThrow(/identity changed/);
  expect(fs.readFileSync(path.join(f.outside, "tasks.md"), "utf8")).toBe(
    "outside unchanged",
  );
});
test("relative file names cannot bypass managed ancestors", () => {
  const f = fixture();
  const paths = resolveChangePaths(f.project, "change-a");
  for (const relative of [
    "",
    "../tasks.md",
    "/etc/passwd",
    "a\\b",
    "a//b",
    "a/./b",
    "a/%2e%2e/b",
    "a\0b",
  ])
    expect(() => paths.file(relative)).toThrow();
});
