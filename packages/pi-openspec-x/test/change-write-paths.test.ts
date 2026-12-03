import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { openProjectWritePaths } from "../src/change-paths.ts";
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-write-paths-"));
  roots.push(root);
  const project = path.join(root, "project"),
    outside = path.join(root, "outside");
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "review.json"), "outside original");
  return {
    root,
    project,
    outside,
    change: path.join(project, ...directory),
  };
}
const directory = [".pi", "opsx", "reviews"];
const targets = ["other.json", "review.json"];
test("descriptor-backed replacement confirms exact bytes and refuses writes after close", () => {
  const f = fixture(),
    w = openProjectWritePaths(f.project, directory, targets);
  try {
    w.replaceAtomic("review.json", "first");
    w.replaceAtomic("review.json", "second");
    expect(w.readText("review.json")).toBe("second");
    expect(fs.readdirSync(f.change)).toEqual(["review.json"]);
  } finally {
    w.close();
  }
  expect(() => w.replaceAtomic("review.json", "late")).toThrow(/closed/);
});
test("all declared targets are validated before publishing an independent record", () => {
  const f = fixture();
  fs.mkdirSync(f.change, { recursive: true });
  fs.symlinkSync(
    path.join(f.outside, "review.json"),
    path.join(f.change, "review.json"),
  );
  expect(() => openProjectWritePaths(f.project, directory, targets)).toThrow(
    /non-link/,
  );
  expect(fs.existsSync(path.join(f.change, targets[0]!))).toBe(false);
  expect(fs.readFileSync(path.join(f.outside, "review.json"), "utf8")).toBe(
    "outside original",
  );
  expect(() =>
    openProjectWritePaths(f.project, ["../outside"], targets),
  ).toThrow();
  expect(fs.readdirSync(f.outside)).toEqual(["review.json"]);
});
test("hard-linked write targets and undeclared filenames cannot be written", () => {
  const f = fixture();
  fs.mkdirSync(f.change, { recursive: true });
  fs.linkSync(
    path.join(f.outside, "review.json"),
    path.join(f.change, "review.json"),
  );
  expect(() => openProjectWritePaths(f.project, directory, targets)).toThrow(
    /non-link/,
  );
  fs.unlinkSync(path.join(f.change, "review.json"));
  const w = openProjectWritePaths(f.project, directory, targets);
  try {
    expect(() => w.replaceAtomic("../outside", "bad")).toThrow(/Undeclared/);
    expect(() => w.replaceAtomic(targets[0]!, "data", -1)).toThrow(/budget/);
    expect(fs.existsSync(path.join(f.change, targets[0]!))).toBe(false);
  } finally {
    w.close();
  }
});
test("replaced managed directory is rejected before data reaches an outside path", () => {
  const f = fixture(),
    w = openProjectWritePaths(f.project, directory, targets);
  try {
    fs.renameSync(f.change, f.change + "-old");
    fs.symlinkSync(f.outside, f.change, "dir");
    expect(() => w.replaceAtomic(targets[0]!, "bad")).toThrow(
      /directory changed/,
    );
    expect(fs.readdirSync(f.outside)).toEqual(["review.json"]);
    expect(fs.readFileSync(path.join(f.outside, "review.json"), "utf8")).toBe(
      "outside original",
    );
  } finally {
    w.close();
  }
});
test("a real directory swap at file open cannot redirect the pinned descriptor", () => {
  const f = fixture(),
    w = openProjectWritePaths(f.project, directory, targets);
  const original = fs.openSync;
  let swapped = false;
  vi.spyOn(mutableFs, "openSync").mockImplementation((...args) => {
    if (!swapped && String(args[0]).includes("/.opsx-")) {
      swapped = true;
      fs.renameSync(f.change, f.change + "-old");
      fs.symlinkSync(f.outside, f.change, "dir");
    }
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  try {
    expect(() => w.replaceAtomic(targets[0]!, "never outside")).toThrow();
    expect(swapped).toBe(true);
    expect(fs.readdirSync(f.outside)).toEqual(["review.json"]);
    expect(fs.readFileSync(path.join(f.outside, "review.json"), "utf8")).toBe(
      "outside original",
    );
  } finally {
    w.close();
  }
});
test("atomic write failure leaves the old complete file and removes its owned temporary", () => {
  const f = fixture();
  fs.mkdirSync(f.change, { recursive: true });
  fs.writeFileSync(path.join(f.change, "review.json"), "old complete");
  const w = openProjectWritePaths(f.project, directory, targets);
  vi.spyOn(mutableFs, "writeSync").mockImplementation(() => {
    throw new Error("fixture write failure");
  });
  syncBuiltinESMExports();
  try {
    expect(() => w.replaceAtomic("review.json", "new text")).toThrow(
      /fixture write failure/,
    );
    expect(fs.readFileSync(path.join(f.change, "review.json"), "utf8")).toBe(
      "old complete",
    );
    expect(fs.readdirSync(f.change)).toEqual(["review.json"]);
  } finally {
    w.close();
  }
});
test("fsync failure is not reported as a confirmed replacement", () => {
  const f = fixture(),
    w = openProjectWritePaths(f.project, directory, targets);
  vi.spyOn(mutableFs, "fsyncSync").mockImplementation(() => {
    throw new Error("fixture fsync failure");
  });
  syncBuiltinESMExports();
  try {
    expect(() => w.replaceAtomic(targets[0]!, "candidate\n")).toThrow(
      /fixture fsync failure/,
    );
  } finally {
    w.close();
  }
});
