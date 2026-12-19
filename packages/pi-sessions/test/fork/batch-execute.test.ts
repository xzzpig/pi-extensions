import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./batch-fixture.ts";
import { preview } from "../../src/fork/batch-archive/plan.ts";
import { execute } from "../../src/fork/batch-archive/execute.ts";
import {
  renameSync,
  appendFileSync,
  unlinkSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { sidecarPath } from "../../src/fork/archive-sidecar.ts";
test("changed trees never expand the approved set", async (t) => {
  const { add, req, dir } = fixture(t);
  const a = add("a"),
    b = add("b"),
    c = add("c"),
    d = add("d"),
    e = add(
      "e",
      dir + "/sessions/--example--/2020-01-01T00-00-00-000Z_parent.jsonl",
    ),
    f = add("f");
  mkdirSync(f.slice(0, -6));
  const p = await preview(req);
  add("child", a);
  unlinkSync(b);
  appendFileSync(c, "\n");
  renameSync(d, d + ".old");
  add("d");
  add("parent");
  const g = add("g");
  const r = await execute(p);
  assert.deepEqual(r, {
    completed: 1,
    skipped: 5,
    reasons: new Set(["membership or file changed"]),
    failed: 0,
    remaining: 0,
    error: "",
  });
  for (const file of [a, c, d, e, g]) assert.ok(existsSync(file));
  const dest = f.replace("/sessions/", "/sessions-archive/");
  assert.ok(existsSync(sidecarPath(dest)));
  assert.ok(existsSync(dest.slice(0, -6)));
  const next = await preview(req);
  process.env.PI_SESSIONS_ARCHIVE_DIR = join(dir, "other");
  assert.equal((await execute(next)).remaining, next.trees.length);
});
import { copyFileSync, chmodSync } from "node:fs";
import { setGuardProbe } from "../../src/fork/guard-probe.ts";
test("partial companion stops next tree", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  mkdirSync(a.slice(0, -6));
  const b = add("b");
  const p = await preview(req);
  const reset = setGuardProbe((e) => {
    if (e.kind === "companion-before-move") throw new Error("fault");
  });
  t.after(reset);
  const r = await execute(p);
  assert.equal(r.failed, 1);
  assert.equal(r.remaining, 1);
  assert.ok(!existsSync(a) && existsSync(b));
  assert.ok(!existsSync(b.replace("/sessions/", "/sessions-archive/")));
});
test("remote stops after partial tree", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    b = add("b"),
    child = add("child", b),
    c = add("c");
  const p = await preview(req);
  process.env.FAKE_RCLONE_FAIL_COMMAND = "copyto";
  process.env.FAKE_RCLONE_FAIL_MATCH = "_child.jsonl";
  const r = await execute(p);
  assert.equal(r.completed, 1, r.error);
  assert.equal(r.failed, 1);
  assert.equal(r.remaining, 1);
  assert.doesNotMatch(
    readFileSync(join(dir, "log"), "utf8"),
    /copyto.*_c\.jsonl/,
  );
  assert.match(r.error, /retained/i);
  assert.ok(
    !existsSync(a) && !existsSync(b) && existsSync(child) && existsSync(c),
  );
});
import { readFileSync, symlinkSync } from "node:fs";
import { setReadProbe } from "../../src/fork/io-probe.ts";
test("root and slug aliases preserve the approved members", async (t) => {
  const { dir, add, req } = fixture(t);
  const a = add("a");
  add("b", a);
  renameSync(join(dir, "sessions"), join(dir, "live"));
  symlinkSync("live", join(dir, "sessions"));
  symlinkSync("--example--", join(dir, "live", "--alias--"));
  const p = await preview({ ...req, cwd: "/alias" });
  assert.equal(p.trees[0]?.snapshot.size, 2);
  assert.equal((await execute(p)).completed, 1);
  assert.ok(!existsSync(a));
});
test("retargeted prospective library stops without writes", async (t) => {
  const { dir, add, req } = fixture(t);
  const file = add("a");
  const link = join(dir, "link");
  for (const name of ["one", "two"]) mkdirSync(join(dir, name));
  symlinkSync("one", link);
  process.env.PI_SESSIONS_ARCHIVE_DIR = join(link, "archive");
  const p = await preview(req);
  unlinkSync(link);
  symlinkSync("two", link);
  assert.equal((await execute(p)).remaining, 1);
  assert.ok(existsSync(file) && !existsSync(join(link, "archive")));
});
test("revalidation read failure stops further trees", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a"),
    b = add("b");
  const p = await preview(req);
  t.after(
    setReadProbe((e) => {
      if (e.kind === "readStart" && e.path === a)
        throw new Error("read failure");
    }),
  );
  const r = await execute(p);
  assert.equal(r.failed, 1);
  assert.equal(r.remaining, 1);
  assert.match(r.error, /read failure/);
  assert.ok(existsSync(a) && existsSync(b));
});
import { RcloneClient } from "../../src/fork/rclone/client.ts";
test("replacement during remote listing skips changed root and continues", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    b = add("b");
  const p = await preview(req);
  const list = RcloneClient.prototype.lsjson;
  let replaced = false;
  t.after(() => {
    RcloneClient.prototype.lsjson = list;
  });
  RcloneClient.prototype.lsjson = async function (...args) {
    if (!replaced) {
      replaced = true;
      renameSync(a, a + ".old");
      add("a");
    }
    return list.apply(this, args);
  };
  const r = await execute(p);
  assert.ok(replaced);
  assert.equal(r.skipped, 1);
  assert.equal(r.completed, 1, r.error);
  assert.ok(existsSync(a) && !existsSync(b));
});

function fakeRemote(dir: string) {
  const cli = join(dir, "rclone");
  copyFileSync(join(import.meta.dirname, "fixtures/fake-rclone.mjs"), cli);
  chmodSync(cli, 0o755);
  Object.assign(process.env, {
    PATH: dir + ":" + process.env.PATH,
    PI_SESSIONS_ARCHIVE_DIR: "rclone://nas/test",
    FAKE_RCLONE_LOG: join(dir, "log"),
    FAKE_RCLONE_ROOT: join(dir, "remote"),
  });
  mkdirSync(process.env.FAKE_RCLONE_ROOT!);
}
import { setPending } from "../../src/state.ts";
test("replacement of later child during target stat skips tree before upload", async (t) => {
  const { add, dir, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    child = add("child", a),
    b = add("b");
  const p = await preview(req);
  const stat = RcloneClient.prototype.stat;
  let changed = false;
  t.after(() => {
    RcloneClient.prototype.stat = stat;
  });
  RcloneClient.prototype.stat = async function (...args) {
    if (!changed) {
      changed = true;
      renameSync(child, child + ".old");
      add("child", a);
    }
    return stat.apply(this, args);
  };
  const r = await execute(p);
  assert.ok(changed);
  assert.equal(r.skipped, 1, r.error);
  assert.equal(r.completed, 1);
  assert.ok(existsSync(a) && existsSync(child) && !existsSync(b));
  assert.doesNotMatch(
    readFileSync(join(dir, "log"), "utf8"),
    /copyto.*_(a|child)\.jsonl/,
  );
});
test("pending bookkeeping failure identifies completed transfer and stops", async (t) => {
  const { add, dir, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    child = add("child", a),
    b = add("b");
  setPending("a", {
    path: a,
    cwd: req.cwd,
    requestedAt: new Date().toISOString(),
  });
  mkdirSync(join(dir, "pi-sessions-state.json.tmp"));
  const r = await execute(await preview(req));
  assert.equal(r.failed, 1, r.error);
  assert.equal(r.remaining, 1);
  assert.match(
    r.error,
    /Completed transfers: .*_a.jsonl; pending marker cleanup failed.*EISDIR.*not attempted: .*_child.jsonl/,
  );
  assert.ok(!existsSync(a) && existsSync(child) && existsSync(b));
});
for (const phase of ["confirmation", "listing", "target probe"])
  test(`companion becomes current after ${phase}`, async (t) => {
    const { add, dir, req } = fixture(t);
    if (phase !== "confirmation") fakeRemote(dir);
    const a = add("a"),
      b = add("b");
    const folder = a.slice(0, -6);
    mkdirSync(folder);
    const nested = join(folder, "nested.jsonl");
    copyFileSync(a, nested);
    const batch = await preview(req);
    assert.equal(batch.trees.length, 2);
    const protect = () => {
      req.current = () => nested;
    };
    const proto = RcloneClient.prototype;
    const { lsjson, stat } = proto;
    t.after(() => {
      proto.lsjson = lsjson;
      proto.stat = stat;
    });
    if (phase === "confirmation") protect();
    else if (phase === "listing")
      proto.lsjson = async function (...args) {
        protect();
        return lsjson.apply(this, args);
      };
    else
      proto.stat = async function (...args) {
        protect();
        return stat.apply(this, args);
      };
    const r = await execute(batch);
    assert.equal(r.skipped, 1, r.error);
    assert.equal(r.completed, 1, r.error);
    assert.ok(existsSync(a) && existsSync(nested) && !existsSync(b));
    if (phase !== "confirmation")
      assert.doesNotMatch(
        readFileSync(join(dir, "log"), "utf8"),
        /copyto.*(_a\.|nested\.jsonl)/,
      );
  });
test("local source vanishes at handoff after preparation", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a"), b = add("b");
  const batch = await preview(req);
  const running = execute(batch);
  unlinkSync(a);
  const { skipped, completed, failed, remaining } = await running;
  assert.deepEqual([skipped, completed, failed, remaining], [1, 1, 0, 0]);
  assert.ok(existsSync(b.replace("/sessions/", "/sessions-archive/")));
});
