import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./batch-fixture.ts";
import { createLocalHost, preview } from "../../src/fork/batch-archive/plan.ts";
import { execute } from "../../src/fork/batch-archive/execute.ts";
import type { BatchProgressEvent } from "../../src/fork/batch-archive/protocol.ts";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { sidecarPath } from "../../src/fork/archive-sidecar.ts";
import { setGuardProbe } from "../../src/fork/guard-probe.ts";
import { setReadProbe } from "../../src/fork/io-probe.ts";
import { ambiguousRemoteParentKeys } from "./file-parent-fixture.ts";
import { RcloneClient, RcloneError } from "../../src/fork/rclone/client.ts";
import { setPending } from "../../src/state.ts";
import { cwdDirName } from "../../src/paths.ts";
import {
  REMOTE_SUMMARY_VERSION,
  remoteSessionLayout,
  serializeRemoteSummary,
  type RemoteSummary,
} from "../../src/fork/storage/remote.ts";
import type { RcloneArchiveLocation } from "../../src/fork/storage/config.ts";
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
  appendFileSync(a, "\n");
  let hits = 0;
  t.after(
    setReadProbe((e) => {
      if (e.kind === "readStart" && e.path === a) {
        hits++;
        throw new Error("read failure");
      }
    }),
  );
  const r = await execute(p);
  assert.equal(hits, 1);
  assert.equal(r.failed, 1);
  assert.equal(r.remaining, 1);
  assert.match(r.error, /read failure/);
  assert.ok(existsSync(a) && existsSync(b));
});
function onFirstProbe(
  t: TestContext,
  action: "remote-parents" | "preflight",
  change: () => void,
) {
  let active = false;
  let triggered = false;
  const stat = RcloneClient.prototype.stat;
  t.after(() => {
    RcloneClient.prototype.stat = stat;
  });
  RcloneClient.prototype.stat = async function (...args) {
    if (active && !triggered) {
      triggered = true;
      change();
    }
    return stat.apply(this, args);
  };
  return (event: BatchProgressEvent) => {
    active =
      event.phase === "execute" &&
      event.treeIndex === 1 &&
      event.action === action;
  };
}

test("replacement during parent stat skips changed root and continues", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    b = add("b");
  const p = await preview(req);
  const progress = onFirstProbe(t, "remote-parents", () => {
    renameSync(a, a + ".old");
    add("a");
  });
  const r = await execute(p, { progress });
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
test("replacement of later child during target stat skips tree before upload", async (t) => {
  const { add, dir, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    child = add("child", a),
    b = add("b");
  const p = await preview(req);
  const progress = onFirstProbe(t, "preflight", () => {
    renameSync(child, child + ".old");
    add("child", a);
  });
  const r = await execute(p, { progress });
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
for (const phase of ["confirmation", "parent probe", "target probe"])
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
    if (phase === "confirmation") protect();
    const r = await execute(
      batch,
      phase === "confirmation"
        ? {}
        : {
            progress: onFirstProbe(
              t,
              phase === "parent probe" ? "remote-parents" : "preflight",
              protect,
            ),
          },
    );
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
  const a = add("a"),
    b = add("b");
  const batch = await preview(req);
  const running = execute(batch);
  unlinkSync(a);
  const { skipped, completed, failed, remaining } = await running;
  assert.deepEqual([skipped, completed, failed, remaining], [1, 1, 0, 0]);
  assert.ok(existsSync(b.replace("/sessions/", "/sessions-archive/")));
});

const REMOTE_LOCATION: RcloneArchiveLocation = {
  kind: "rclone",
  remote: "nas",
  directory: "test",
  target: "nas:test",
};
function readInvocations(dir: string) {
  const log = join(dir, "log");
  if (!existsSync(log)) return [];
  const text = readFileSync(log, "utf8").trim();
  if (!text) return [];
  return text
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          command: string;
          args: string[];
          argv: string[];
        },
    );
}
function remoteLocalPath(dir: string, remotePath: string) {
  const index = remotePath.indexOf(":");
  assert.ok(index > 0, `not a remote path: ${remotePath}`);
  return join(dir, "remote", remotePath.slice(index + 1));
}
function seedRemote(
  dir: string,
  options: {
    slug: string;
    filename: string;
    id: string;
    writeSummary?: boolean;
    missingCompanion?: boolean;
  },
) {
  const layout = remoteSessionLayout(REMOTE_LOCATION, {
    slug: options.slug,
    filename: options.filename,
  });
  const bodyPath = remoteLocalPath(dir, layout.jsonlPath);
  mkdirSync(dirname(bodyPath), { recursive: true });
  const body =
    JSON.stringify({
      type: "session",
      version: 3,
      id: options.id,
      cwd: "/example",
      timestamp: "2020-01-01T00:00:00Z",
    }) + "\n";
  writeFileSync(bodyPath, body);
  if (options.writeSummary === false) return;
  const summary: RemoteSummary = {
    version: REMOTE_SUMMARY_VERSION,
    id: options.id,
    idPresent: true,
    idNegativeZero: false,
    name: null,
    cwd: "/example",
    parentSessionPath: null,
    parentPresent: false,
    firstEntryId: null,
    firstMessage: null,
    created: "2020-01-01T00:00:00.000Z",
    modified: "2020-01-01T00:00:00.000Z",
    archivedAt: "2020-01-01T00:00:00.000Z",
    messageCount: 0,
    jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(body) },
    companions: options.missingCompanion
      ? [{ path: `${layout.stem}/notes.txt`, size: 5 }]
      : [],
  };
  writeFileSync(
    remoteLocalPath(dir, layout.summaryPath),
    serializeRemoteSummary(summary),
  );
}

test("empty and duplicate batch parent candidates issue zero and one probes", async (t) => {
  const { dir, add } = fixture(t);
  fakeRemote(dir);
  const a = add("a");
  const client = new RcloneClient();
  await ambiguousRemoteParentKeys(client, REMOTE_LOCATION, a, { members: [] });
  assert.deepEqual(readInvocations(dir), []);
  await ambiguousRemoteParentKeys(client, REMOTE_LOCATION, a, {
    members: [a, a],
  });
  const calls = readInvocations(dir);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.args.includes("--stat"));
  assert.ok(calls[0]!.args.at(-1)?.endsWith(basename(a)));
});

test("preview is local-only and execute orders per-tree rclone requests", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a");
  const b = add("b");
  const p = await preview(req);
  assert.deepEqual(
    p.trees.map((tree) => tree.root),
    [a, b],
  );
  assert.equal(p.location?.kind, "rclone");
  assert.equal(existsSync(join(dir, "log")), false);
  process.env.FAKE_RCLONE_FAIL_AUTH = "1";
  const unreachable = await preview(req);
  assert.deepEqual(
    unreachable.trees.map((tree) => tree.root),
    [a, b],
  );
  assert.equal(existsSync(join(dir, "log")), false);
  delete process.env.FAKE_RCLONE_FAIL_AUTH;
  const events: BatchProgressEvent[] = [];
  const r = await execute(p, { progress: (event) => events.push(event) });
  assert.equal(r.completed, 2, r.error);
  for (const action of ["remote-parents", "preflight", "upload"] as const)
    assert.ok(
      events.some(
        (event) =>
          event.phase === "execute" &&
          event.action === action &&
          event.treeIndex === 1,
      ),
    );
  const calls = readInvocations(dir);
  assert.ok(!calls.some(({ args }) => args.includes("--recursive")));
  assert.ok(
    calls.every(
      ({ command, args }) => command !== "lsjson" || args.includes("--stat"),
    ),
  );
  assert.ok(calls[0]!.args.at(-1)?.endsWith(basename(a)));
  const firstB = calls.findIndex(({ args }) =>
    args.some((arg) => arg.includes(basename(b))),
  );
  assert.ok(firstB > 0 && calls[firstB]!.args.includes("--stat"));
  const copyto = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.command === "copyto");
  const aCopies = copyto.filter(({ call }) =>
    call.args.some((arg) => arg.includes(basename(a))),
  );
  const bCopies = copyto.filter(({ call }) =>
    call.args.some((arg) => arg.includes(basename(b))),
  );
  assert.ok(aCopies.length > 0 && bCopies.length > 0);
  assert.ok(aCopies.every(({ index }) => index < firstB));
  assert.ok(bCopies.every(({ index }) => index > firstB));
});

test("per-tree remote parent scope keeps a later tree's missing summary from blocking earlier trees", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    b = add("b"),
    c = add("c");
  const batch = await preview(req);
  assert.deepEqual(
    batch.trees.map((tree) => tree.root),
    [a, b, c],
  );
  assert.equal(existsSync(join(dir, "log")), false);
  seedRemote(dir, {
    slug: cwdDirName(req.cwd),
    filename: basename(b),
    id: "b",
    writeSummary: false,
  });
  const requests: number[] = [];
  const r = await execute(batch, {
    permits: {
      acquire: async (request) => {
        requests.push(request.treeIndex);
        return { allowed: true };
      },
    },
  });
  assert.equal(r.completed, 1, r.error);
  assert.equal(r.failed, 1, r.error);
  assert.equal(r.remaining, 1);
  assert.match(r.error, /Missing remote summary/);
  assert.deepEqual(requests, [1, 2]);
  const calls = readInvocations(dir);
  assert.ok(
    calls.some(
      (call) =>
        call.command === "copyto" &&
        call.args.some((arg) => arg.includes(basename(a))),
    ),
  );
  assert.ok(
    !calls.some(
      (call) =>
        call.command === "copyto" &&
        call.args.some(
          (arg) => arg.includes(basename(b)) || arg.includes(basename(c)),
        ),
    ),
  );
  assert.ok(!existsSync(a) && existsSync(b) && existsSync(c));
});

test("remote parent ambiguity skips the whole tree and continues", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a");
  const child = add(
    "child",
    `/foreign/sessions/${cwdDirName(req.cwd)}/${basename(a)}`,
  );
  const b = add("b");
  const batch = await preview(req);
  assert.deepEqual(
    batch.trees.map((tree) => [tree.root, tree.snapshot.size]),
    [
      [a, 2],
      [b, 1],
    ],
  );
  seedRemote(dir, {
    slug: cwdDirName(req.cwd),
    filename: basename(a),
    id: "different",
  });
  const r = await execute(batch);
  assert.equal(r.skipped, 1, r.error);
  assert.equal(r.completed, 1, r.error);
  assert.equal(r.failed, 0);
  assert.equal(r.remaining, 0);
  assert.ok(r.reasons.has("changed or ambiguous"));
  const calls = readInvocations(dir);
  assert.ok(
    !calls.some(
      (call) =>
        call.command === "copyto" &&
        call.args.some(
          (arg) => arg.includes(basename(a)) || arg.includes(basename(child)),
        ),
    ),
  );
  assert.ok(
    calls.some(
      (call) =>
        call.command === "copyto" &&
        call.args.some((arg) => arg.includes(basename(b))),
    ),
  );
  assert.ok(existsSync(a) && existsSync(child) && !existsSync(b));
});

test("per-tree remote parent scope includes logical and physical slug aliases", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a");
  const child = add(
    "child",
    `/foreign/sessions/${cwdDirName(req.cwd)}/${basename(a)}`,
  );
  renameSync(join(dir, "sessions"), join(dir, "live"));
  symlinkSync("live", join(dir, "sessions"));
  symlinkSync("--example--", join(dir, "live", "--alias--"));
  const batch = await preview({ ...req, cwd: "/alias" });
  assert.equal(batch.trees.length, 1);
  assert.equal(batch.trees[0]!.snapshot.size, 2);
  seedRemote(dir, {
    slug: cwdDirName(req.cwd),
    filename: basename(a),
    id: "different",
  });
  const r = await execute(batch);
  assert.equal(r.skipped, 1, r.error);
  assert.equal(r.completed, 0);
  assert.ok(r.reasons.has("changed or ambiguous"));
  const calls = readInvocations(dir);
  for (const slug of ["--alias--", "--example--"]) {
    assert.ok(
      calls.some(
        ({ args }) =>
          args.includes("--stat") &&
          args.at(-1)?.endsWith(`/${slug}/${basename(a)}`),
      ),
    );
  }
  assert.ok(
    calls.some(
      (call) =>
        call.command === "cat" &&
        call.args.some(
          (arg) =>
            arg.includes("--example--") &&
            arg.includes(basename(a).replace(/\.jsonl$/, ".meta.json")),
        ),
    ),
  );
  assert.ok(!calls.some((call) => call.command === "copyto"));
  assert.ok(existsSync(a) && existsSync(child));
});

test("scoped parent check rejects missing companions without recursive listing", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a");
  const b = add("b");
  const batch = await preview(req);
  seedRemote(dir, {
    slug: cwdDirName(req.cwd),
    filename: basename(a),
    id: "a",
    missingCompanion: true,
  });
  const r = await execute(batch);
  assert.equal(r.failed, 1, r.error);
  assert.match(r.error, /Missing remote payload: .*notes.txt/);
  assert.equal(r.remaining, 1);
  assert.ok(existsSync(a) && existsSync(b));
  const calls = readInvocations(dir);
  assert.ok(
    !calls.some(
      ({ command, args }) =>
        command === "copyto" || args.includes("--recursive"),
    ),
  );
  assert.ok(
    calls.some(
      ({ args }) =>
        args.includes("--stat") && args.at(-1)?.endsWith("/notes.txt"),
    ),
  );
});

test("remote target conflict stops later trees", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    b = add("b");
  const batch = await preview(req);
  assert.equal(existsSync(join(dir, "log")), false);
  const layout = remoteSessionLayout(REMOTE_LOCATION, {
    slug: cwdDirName(req.cwd),
    filename: basename(a),
  });
  const summaryPath = remoteLocalPath(dir, layout.summaryPath);
  mkdirSync(dirname(summaryPath), { recursive: true });
  writeFileSync(summaryPath, "{}");
  const requests: number[] = [];
  const r = await execute(batch, {
    permits: {
      acquire: async (request) => {
        requests.push(request.treeIndex);
        return { allowed: true };
      },
    },
  });
  assert.equal(r.failed, 1, r.error);
  assert.equal(r.remaining, 1);
  assert.equal(r.completed, 0);
  assert.match(r.error, /already exists|conflict/i);
  assert.deepEqual(requests, [1]);
  assert.ok(!readInvocations(dir).some((call) => call.command === "copyto"));
  assert.ok(existsSync(a) && existsSync(b));
});

test("parent stat timeout stops the batch before target checks", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    b = add("b");
  const progress = onFirstProbe(t, "remote-parents", () => {
    throw new RcloneError("timeout", "lsjson --stat timed out");
  });
  const r = await execute(await preview(req), { progress });
  assert.equal(r.failed, 1, r.error);
  assert.equal(r.remaining, 1);
  assert.match(r.error, /lsjson --stat timed out/);
  assert.deepEqual(readInvocations(dir), []);
  assert.ok(existsSync(a) && existsSync(b));
});

test("remote query failure fails the current tree and stops later trees", async (t) => {
  const { dir, add, req } = fixture(t);
  fakeRemote(dir);
  const a = add("a"),
    b = add("b");
  const batch = await preview(req);
  process.env.FAKE_RCLONE_FAIL_COMMAND = "lsjson";
  const r = await execute(batch);
  assert.equal(r.failed, 1, r.error);
  assert.equal(r.remaining, 1);
  assert.equal(r.completed, 0);
  assert.equal(r.skipped, 0);
  assert.match(r.error, /simulated lsjson failure/);
  assert.ok(!readInvocations(dir).some((call) => call.command === "copyto"));
  assert.ok(existsSync(a) && existsSync(b));
});

test("target drift before permit leaves current and later trees remaining", async (t) => {
  const { add, req, dir } = fixture(t);
  const a = add("a"),
    b = add("b");
  const batch = await preview(req);
  process.env.PI_SESSIONS_ARCHIVE_DIR = join(dir, "other");
  const requests: number[] = [];
  const r = await execute(batch, {
    permits: {
      acquire: async (request) => {
        requests.push(request.treeIndex);
        return { allowed: true };
      },
    },
  });
  assert.deepEqual(requests, []);
  assert.equal(r.failed, 0);
  assert.equal(r.completed, 0);
  assert.equal(r.skipped, 0);
  assert.equal(r.remaining, 2);
  assert.match(r.error, /Archive target changed/);
  assert.ok(existsSync(a) && existsSync(b));
  assert.ok(!existsSync(join(dir, "other")));
});

test("target drift after permit fails the started tree and leaves later trees remaining", async (t) => {
  const { add, req, dir } = fixture(t);
  const a = add("a"),
    b = add("b");
  const batch = await preview(req);
  const requests: number[] = [];
  const r = await execute(batch, {
    permits: {
      acquire: async (request) => {
        requests.push(request.treeIndex);
        process.env.PI_SESSIONS_ARCHIVE_DIR = join(dir, "other");
        return { allowed: true };
      },
    },
  });
  assert.deepEqual(requests, [1]);
  assert.equal(r.failed, 1, r.error);
  assert.equal(r.completed, 0);
  assert.equal(r.skipped, 0);
  assert.equal(r.remaining, 1);
  assert.match(r.error, /Archive target changed/);
  assert.ok(existsSync(a) && existsSync(b));
  assert.ok(!existsSync(join(dir, "other")));
});

test("unavailable host snapshot prevents starting any tree", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a"),
    b = add("b");
  const batch = await preview(req);
  const requests: number[] = [];
  const r = await execute(batch, {
    host: {
      snapshot() {
        throw new Error("host unavailable");
      },
    },
    permits: {
      acquire: async (request) => {
        requests.push(request.treeIndex);
        return { allowed: true };
      },
    },
  });
  assert.deepEqual(requests, []);
  assert.equal(r.failed, 0);
  assert.equal(r.completed, 0);
  assert.equal(r.remaining, 2);
  assert.match(r.error, /host unavailable/);
  assert.ok(existsSync(a) && existsSync(b));
});

test("per-tree permits stop before starting later trees", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a"),
    b = add("b");
  const batch = await preview(req);
  const requests: Array<[number, number, string]> = [];
  const r = await execute(batch, {
    permits: {
      acquire: async (request) => {
        requests.push([request.treeIndex, request.treeTotal, request.root]);
        return request.treeIndex === 1
          ? { allowed: true }
          : { allowed: false, reason: "stopped" };
      },
    },
  });
  assert.deepEqual(requests, [
    [1, 2, a],
    [2, 2, b],
  ]);
  assert.equal(r.completed, 1);
  assert.equal(r.remaining, 1);
  assert.equal(r.failed, 0);
  assert.equal(r.error, "");
  assert.ok(!existsSync(a) && existsSync(b));
});

test("local beforeWrite re-reads current and skips the tree on protection drift", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const folder = a.slice(0, -6);
  mkdirSync(folder);
  const nested = join(folder, "nested.jsonl");
  copyFileSync(a, nested);
  const batch = await preview(req);
  assert.equal(batch.trees.length, 1);
  let current: string | undefined;
  const local = createLocalHost(req);
  const host = { snapshot: () => ({ ...local.snapshot(), current }) };
  let opens = 0;
  t.after(
    setGuardProbe((event) => {
      if (event.kind === "header-before-open" && event.path === a) {
        opens++;
        if (opens === 2) current = nested;
      }
    }),
  );
  const r = await execute(batch, { host });
  assert.equal(opens, 2);
  assert.equal(r.skipped, 1);
  assert.equal(r.failed, 0);
  assert.equal(r.completed, 0);
  assert.ok(r.reasons.has("protected"));
  assert.ok(existsSync(a) && existsSync(nested));
  assert.ok(!existsSync(a.replace("/sessions/", "/sessions-archive/")));
});

test("local write keeps local-archive as the last action at handoff", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const batch = await preview(req);
  const events: BatchProgressEvent[] = [];
  let lastDuringWrite: BatchProgressEvent | undefined;
  t.after(
    setGuardProbe((event) => {
      if (event.kind === "before-move" && event.path === a)
        lastDuringWrite = events.at(-1);
    }),
  );
  const r = await execute(batch, {
    progress: (event) => events.push(event),
  });
  assert.equal(r.completed, 1, r.error);
  assert.equal(lastDuringWrite?.phase, "execute");
  assert.equal(lastDuringWrite?.action, "local-archive");
  assert.equal(lastDuringWrite?.treeIndex, 1);
  const executeEvents = events.filter((event) => event.phase === "execute");
  const lastBeforeComplete = executeEvents
    .filter((event) => event.action !== "tree-complete")
    .at(-1);
  assert.equal(lastBeforeComplete?.action, "local-archive");
  const lastIndex = (action: BatchProgressEvent["action"]) => {
    for (let index = executeEvents.length - 1; index >= 0; index--)
      if (executeEvents[index]!.action === action) return index;
    return -1;
  };
  assert.ok(lastIndex("local-archive") > lastIndex("verify"));
  assert.ok(lastIndex("local-archive") > lastIndex("target-check"));
});

test("preview verify reports eligible totals, ordinals and terminal before directory end", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  add("recent", undefined, "2026-01-01T00:00:00Z");
  const dest = b.replace("/sessions/", "/sessions-archive/");
  mkdirSync(dest, { recursive: true });
  const events: BatchProgressEvent[] = [];
  const batch = await preview(req, {
    progress: (event) => events.push(event),
  });
  assert.deepEqual(
    batch.trees.map((tree) => tree.root),
    [a],
  );
  assert.ok(batch.skipped.includes("recent activity"));
  assert.ok(batch.skipped.includes("invalid-destination"));
  const dir = dirname(a);
  const verify = events.filter(
    (event) =>
      event.phase === "preview" &&
      event.action === "verify" &&
      event.unit === "tree",
  );
  assert.deepEqual(
    verify.map((event) => [
      event.completed,
      event.total,
      event.treeIndex,
      event.treeTotal,
      event.path,
    ]),
    [
      [0, 2, 1, 2, dir],
      [1, 2, 2, 2, dir],
      [2, 2, 2, 2, dir],
    ],
  );
  const terminalIndex = events.findIndex(
    (event) =>
      event.phase === "preview" &&
      event.action === "verify" &&
      event.completed === 2 &&
      event.total === 2,
  );
  const dirEndIndex = events.findIndex(
    (event) =>
      event.phase === "preview" &&
      event.action === "scan" &&
      event.unit === "directory" &&
      event.completed === 1 &&
      event.total === 1,
  );
  assert.ok(terminalIndex >= 0 && dirEndIndex > terminalIndex);
});

test("preview verify reports per-directory totals and terminal before switching directories", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  add("b");
  const other = add("other", undefined, undefined, "/other");
  add("other-recent", undefined, "2026-01-01T00:00:00Z", "/other");
  const events: BatchProgressEvent[] = [];
  const batch = await preview(
    { ...req, all: true },
    { progress: (event) => events.push(event) },
  );
  assert.equal(batch.trees.length, 3);
  const dirExample = dirname(a);
  const dirOther = dirname(other);
  const verify = events.filter(
    (event) =>
      event.phase === "preview" &&
      event.action === "verify" &&
      event.unit === "tree",
  );
  assert.deepEqual(
    verify.map((event) => [
      event.completed,
      event.total,
      event.treeIndex,
      event.treeTotal,
      event.path,
    ]),
    [
      [0, 2, 1, 2, dirExample],
      [1, 2, 2, 2, dirExample],
      [2, 2, 2, 2, dirExample],
      [0, 1, 1, 1, dirOther],
      [1, 1, 1, 1, dirOther],
    ],
  );
  const firstTerminal = events.findIndex(
    (event) =>
      event.phase === "preview" &&
      event.action === "verify" &&
      event.path === dirExample &&
      event.completed === 2 &&
      event.total === 2,
  );
  const firstDirEnd = events.findIndex(
    (event) =>
      event.phase === "preview" &&
      event.action === "scan" &&
      event.unit === "directory" &&
      event.path === dirExample &&
      event.completed === 1 &&
      event.total === 2,
  );
  const secondDirStart = events.findIndex(
    (event) =>
      event.phase === "preview" &&
      event.action === "scan" &&
      event.unit === "directory" &&
      event.path === dirOther &&
      event.completed === 1 &&
      event.total === 2,
  );
  assert.ok(firstTerminal >= 0);
  assert.ok(firstDirEnd > firstTerminal);
  assert.ok(secondDirStart > firstDirEnd);
});

test("progress events report preview scan counts and execute tree actions", async (t) => {
  const { add, req } = fixture(t);
  add("a");
  add("b");
  const previewEvents: BatchProgressEvent[] = [];
  const batch = await preview(req, {
    progress: (event) => previewEvents.push(event),
  });
  assert.ok(
    previewEvents.some(
      (event) =>
        event.phase === "preview" &&
        event.action === "scan" &&
        event.unit === "directory" &&
        event.total === 1 &&
        event.completed === 1,
    ),
  );
  assert.ok(
    previewEvents.some(
      (event) =>
        event.phase === "preview" &&
        event.action === "scan" &&
        event.unit === "file" &&
        event.total === 2 &&
        event.completed === 2,
    ),
  );
  assert.ok(
    previewEvents.some(
      (event) => event.phase === "preview" && event.action === "verify",
    ),
  );
  const executeEvents: BatchProgressEvent[] = [];
  const r = await execute(batch, {
    progress: (event) => executeEvents.push(event),
  });
  assert.equal(r.completed, 2, r.error);
  for (const action of [
    "target-check",
    "verify",
    "local-archive",
    "tree-complete",
  ] as const)
    assert.ok(
      executeEvents.some(
        (event) =>
          event.phase === "execute" &&
          event.action === action &&
          event.treeIndex === 1,
      ),
    );
  assert.ok(
    executeEvents.some(
      (event) =>
        event.action === "tree-complete" &&
        event.completed === 2 &&
        event.total === 2 &&
        event.treeIndex === 2,
    ),
  );
  assert.ok(
    executeEvents.every((event) => event.unit === "tree" && event.total === 2),
  );
});

test("execute refuses a modified tree while stable and newly added components do not rebuild it", async (t) => {
  const { add, req } = fixture(t);
  const parent = add("a-parent");
  const child = add("b-child", parent);
  const modified = add("c-modified");
  const batch = await preview(req);
  assert.deepEqual(
    batch.trees.map((tree) => tree.root),
    [parent, modified],
  );
  const extra = add("d-extra");
  appendFileSync(modified, "\n");
  const components: string[] = [];
  const candidatePairs: number[] = [];
  let beforeWrite = 0;
  t.after(
    setReadProbe((event) => {
      if (event.kind === "batchComponent") components.push(event.path);
      else if (event.kind === "batchCandidatePairs")
        candidatePairs.push(event.count);
      else if (
        event.kind === "batchCheckpoint" &&
        event.checkpoint === "beforeWrite"
      )
        beforeWrite++;
    }),
  );
  const r = await execute(batch);
  assert.deepEqual(
    {
      completed: r.completed,
      skipped: r.skipped,
      failed: r.failed,
      remaining: r.remaining,
      reasons: [...r.reasons],
    },
    {
      completed: 1,
      skipped: 1,
      failed: 0,
      remaining: 0,
      reasons: ["membership or file changed"],
    },
  );
  assert.ok(!existsSync(parent) && !existsSync(child));
  assert.ok(existsSync(modified) && existsSync(extra));
  // Only the modified singleton and the newly added singleton were rebuilt;
  // the stable parent/child tree kept its groups and did not re-match pairs.
  assert.deepEqual(components.sort(), [modified, extra].sort());
  assert.deepEqual(candidatePairs, []);
  assert.equal(beforeWrite, 1);
});

test("execute recomputes a merged relation without expanding approved trees", async (t) => {
  const { add, req } = fixture(t);
  const root = add("a-root");
  const child = add("b-child");
  const batch = await preview(req);
  assert.deepEqual(
    batch.trees.map((tree) => tree.root),
    [root, child],
  );
  writeFileSync(
    child,
    JSON.stringify({
      ...JSON.parse(readFileSync(child, "utf8")),
      parentSession: root,
    }) + "\n",
  );
  const components: string[] = [];
  const candidatePairs: number[] = [];
  t.after(
    setReadProbe((event) => {
      if (event.kind === "batchComponent") components.push(event.path);
      else if (event.kind === "batchCandidatePairs")
        candidatePairs.push(event.count);
    }),
  );
  const r = await execute(batch);
  assert.equal(r.completed, 0);
  assert.equal(r.skipped, 2);
  assert.equal(r.failed, 0);
  assert.equal(r.remaining, 0);
  assert.deepEqual(r.reasons, new Set(["membership or file changed"]));
  assert.ok(existsSync(root) && existsSync(child));
  assert.deepEqual(components, [root]);
  assert.deepEqual(candidatePairs, [1]);
});

test("execute splits an affected component while a stable approved tree completes", async (t) => {
  const { add, req } = fixture(t);
  const parent = add("a-parent");
  const first = add("b-child", parent);
  const second = add("c-child", parent);
  const stable = add("z-stable");
  const batch = await preview(req);
  assert.deepEqual(
    batch.trees.map((tree) => tree.root),
    [parent, stable],
  );
  const other = add("e-other");
  writeFileSync(
    second,
    JSON.stringify({
      ...JSON.parse(readFileSync(second, "utf8")),
      parentSession: other,
    }) + "\n",
  );
  const components: string[] = [];
  const candidatePairs: number[] = [];
  let beforeWrite = 0;
  t.after(
    setReadProbe((event) => {
      if (event.kind === "batchComponent") components.push(event.path);
      else if (event.kind === "batchCandidatePairs")
        candidatePairs.push(event.count);
      else if (
        event.kind === "batchCheckpoint" &&
        event.checkpoint === "beforeWrite"
      )
        beforeWrite++;
    }),
  );
  const r = await execute(batch);
  assert.equal(r.completed, 1, r.error);
  assert.equal(r.skipped, 1);
  assert.equal(r.failed, 0);
  assert.equal(r.remaining, 0);
  assert.deepEqual(r.reasons, new Set(["membership or file changed"]));
  assert.ok(
    existsSync(parent) &&
      existsSync(first) &&
      existsSync(second) &&
      existsSync(other),
  );
  assert.ok(!existsSync(stable));
  assert.deepEqual(components.sort(), [parent, other].sort());
  assert.deepEqual(candidatePairs, [1]);
  assert.equal(beforeWrite, 1);
});

test("execute skips a tree whose parent path alias retargets after confirmation and still archives stable trees", async (t) => {
  const { add, req, dir } = fixture(t);
  const parent = add("a-parent");
  const parentName = basename(parent);
  const alias = join(dir, "sessions", "--alias--");
  const aliasParent = join(alias, parentName);
  const child = add("b-child", aliasParent);
  const stable = add("z-stable");
  symlinkSync(dirname(parent), alias);
  const batch = await preview(req);
  assert.deepEqual(
    batch.trees.map((tree) => tree.root),
    [parent, stable],
  );
  assert.deepEqual(batch.trees[0]?.members, [parent, child]);

  const other = join(dir, "sessions", "--other--");
  mkdirSync(other);
  writeFileSync(
    join(other, parentName),
    JSON.stringify({
      type: "session",
      version: 3,
      id: "other-parent",
      cwd: req.cwd,
      timestamp: "2020-01-01T00:00:00Z",
    }) + "\n",
  );
  unlinkSync(alias);
  symlinkSync(other, alias);
  const parentBefore = readFileSync(parent);
  const childBefore = readFileSync(child);

  const result = await execute(batch);
  assert.equal(result.completed, 1, result.error);
  assert.equal(result.skipped, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 0);
  assert.deepEqual([...result.reasons], ["membership or file changed"]);
  assert.deepEqual(readFileSync(parent), parentBefore);
  assert.deepEqual(readFileSync(child), childBefore);
  assert.ok(!existsSync(stable));
  assert.ok(existsSync(stable.replace("/sessions/", "/sessions-archive/")));
  assert.ok(!existsSync(child.replace("/sessions/", "/sessions-archive/")));
  assert.ok(!existsSync(parent.replace("/sessions/", "/sessions-archive/")));
});

test("execute skips a tree whose existing parent twin is replaced after confirmation", async (t) => {
  const { add, req } = fixture(t);
  const parent = add("a-parent");
  const archiveTwin = parent.replace("/sessions/", "/sessions-archive/");
  mkdirSync(dirname(archiveTwin), { recursive: true });
  writeFileSync(archiveTwin, readFileSync(parent));
  const child = add("b-child", archiveTwin);
  const stable = add("z-stable");
  const batch = await preview(req);
  assert.deepEqual(
    batch.trees.map((tree) => tree.root),
    [parent, stable],
  );
  assert.deepEqual(batch.trees[0]?.members, [parent, child]);

  const replacement =
    JSON.stringify({
      type: "session",
      version: 3,
      id: "conflicting-twin",
      cwd: req.cwd,
      timestamp: "2020-01-01T00:00:00Z",
    }) + "\n";
  writeFileSync(archiveTwin, replacement);
  const parentBefore = readFileSync(parent);
  const childBefore = readFileSync(child);

  const result = await execute(batch);
  assert.equal(result.completed, 1, result.error);
  assert.equal(result.skipped, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 0);
  assert.deepEqual([...result.reasons], ["membership or file changed"]);
  assert.deepEqual(readFileSync(parent), parentBefore);
  assert.deepEqual(readFileSync(child), childBefore);
  assert.equal(readFileSync(archiveTwin, "utf8"), replacement);
  assert.ok(!existsSync(stable));
  assert.ok(existsSync(stable.replace("/sessions/", "/sessions-archive/")));
  assert.ok(!existsSync(child.replace("/sessions/", "/sessions-archive/")));
});

test("execute skips trees affected by a symlink-retargeted non-normalized parent and archives the stable tree", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const c = add("c");
  const scanDir = dirname(a);
  const via = join(scanDir, "via");
  const sub = join(scanDir, "sub");
  const inner = join(sub, "inner");
  mkdirSync(inner, { recursive: true });
  symlinkSync(sub, via);
  symlinkSync(b, join(sub, basename(a)));
  writeFileSync(
    c,
    JSON.stringify({
      ...JSON.parse(readFileSync(c, "utf8")),
      parentSession: `${scanDir}/via/../${basename(a)}`,
    }) + "\n",
  );
  const stableRoot = add("stable-root");
  const stableChild = add("stable-child", stableRoot);
  const archivePath = (path: string) =>
    path.replace("/sessions/", "/sessions-archive/");
  const batch = await preview(req);
  assert.deepEqual(
    batch.trees.map((tree) => tree.root),
    [a, b, stableRoot],
  );
  assert.deepEqual(batch.trees[0]?.members, [a, c]);

  unlinkSync(via);
  symlinkSync(inner, via);
  const aBefore = readFileSync(a);
  const bBefore = readFileSync(b);
  const cBefore = readFileSync(c);

  const result = await execute(batch);
  assert.equal(result.completed, 1, result.error);
  assert.equal(result.skipped, 2);
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 0);
  assert.ok(result.reasons.has("ambiguous parent"));
  for (const file of [a, b, c]) {
    assert.deepEqual(
      readFileSync(file),
      file === a ? aBefore : file === b ? bBefore : cBefore,
    );
    assert.equal(existsSync(archivePath(file)), false);
  }
  assert.equal(existsSync(stableRoot), false);
  assert.equal(existsSync(stableChild), false);
  assert.equal(existsSync(archivePath(stableRoot)), true);
  assert.equal(existsSync(archivePath(stableChild)), true);
});

import { MemoryStore } from "./memory-backend.ts";
import { withLiveHandoff } from "../../src/fork/storage/handoff.ts";
test("M16: memory worker handler skips changed membership and only moves stable trees", async (t) => {
  const { req, add } = fixture(t);
  const parent = add("a");
  const stable = add("z");
  const store = new MemoryStore();
  const factory = () => withLiveHandoff(store);
  const batch = await preview(req, { factory });
  assert.equal(batch.location, undefined);
  assert.equal(batch.libraryId, store.descriptor.id);
  const child = add("b", parent);
  const r = await execute(batch, { factory });
  assert.equal(r.completed, 1, r.error);
  assert.equal(r.skipped, 1);
  assert.ok(existsSync(parent) && existsSync(child) && !existsSync(stable));
  assert.equal((await store.findParentCandidates([stable])).length, 1);
});
test("M13/M16: conflict on child stops before first publication and later trees", async (t) => {
  const { req, add } = fixture(t);
  const parent = add("a");
  const child = add("b", parent);
  const stable = add("z");
  const store = new MemoryStore();
  const factory = () => withLiveHandoff(store);
  const batch = await preview(req, { factory });
  assert.equal(batch.location, undefined);
  assert.equal(batch.libraryId, store.descriptor.id);
  store.checkTarget = async (metadata) => {
    if (metadata.origin.endsWith(basename(child)))
      throw new Error("blocked child");
  };
  const r = await execute(batch, { factory });
  assert.match(r.error, /blocked child/);
  assert.equal(r.remaining, 1);
  assert.ok([parent, child, stable].every((file) => existsSync(file)));
  assert.equal(
    (await store.findParentCandidates([parent, child, stable])).length,
    0,
  );
});

test("M16: injected worker has no ambient file target and rejects changed library", async (t) => {
  const { add, req } = fixture(t);
  const file = add("abc");
  let store = new MemoryStore("one");
  const factory = () => withLiveHandoff(store);
  const batch = await preview(req, { factory });
  assert.equal(batch.location, undefined);
  assert.equal(batch.target, "one");
  process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://unrelated/other";
  store = new MemoryStore("two");
  const r = await execute(batch, { factory });
  assert.equal(r.remaining, 1);
  assert.match(r.error, /target changed/);
  assert.ok(existsSync(file));
});

test("M16: verified logical preview checks target and execution refreshes parent evidence", async (t) => {
  const { req, add } = fixture(t);
  const blocked = add("a"),
    stable = add("z");
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const factory = () => ({
    ...backend,
    descriptor: {
      ...backend.descriptor,
      capabilities: {
        ...backend.descriptor.capabilities,
        batchPreview: "verified" as const,
      },
    },
  });
  const { LiveSessionHandoff } = await import(
    "../../src/fork/storage/live-handoff.ts"
  );
  const { payload } = new LiveSessionHandoff().source(blocked);
  await store.publish(payload);
  let queries = 0;
  const find = backend.findParentCandidates;
  backend.findParentCandidates = async (...args) => {
    queries++;
    return find(...args);
  };
  const batch = await preview(req, { factory });
  assert.deepEqual(
    batch.trees.map((t) => t.root),
    [stable],
  );
  assert.equal(batch.skipped.length, 1);
  assert.match(batch.skipped[0]!, /target exists/);
  assert.ok(queries >= 2);
  const before = queries;
  assert.ok(existsSync(blocked) && existsSync(stable));
  const result = await execute(batch, { factory });
  assert.equal(result.completed, 1, result.error);
  assert.ok(queries > before);
  assert.ok(existsSync(blocked) && !existsSync(stable));
});

for (const probe of ["child", "root"])
  test(`member replacement during second ${probe} target check skips only the changed tree`, async (t) => {
    const { add, dir, req } = fixture(t);
    fakeRemote(dir);
    const a = add("a");
    const child = add("child", a);
    const b = add("b");
    const batch = await preview(req);
    const target = basename(probe === "child" ? child : a);
    const stat = RcloneClient.prototype.stat;
    let checking = false;
    let hits = 0;
    t.after(() => {
      RcloneClient.prototype.stat = stat;
    });
    RcloneClient.prototype.stat = async function (...args) {
      const result = await stat.apply(this, args);
      if (checking && args[0].endsWith("/" + target) && ++hits === 2) {
        renameSync(child, child + ".old");
        add("child", a);
      }
      return result;
    };
    const result = await execute(batch, {
      progress(event) {
        if (event.action === "preflight" && event.treeIndex === 1)
          checking = true;
      },
    });
    assert.equal(hits, 2);
    assert.equal(result.failed, 0, result.error);
    assert.equal(result.skipped, 1);
    assert.equal(result.completed, 1);
    assert.ok(existsSync(a) && existsSync(child) && !existsSync(b));
    assert.doesNotMatch(
      readFileSync(join(dir, "log"), "utf8"),
      /copyto.*_(a|child)\.jsonl/,
    );
  });

for (const pass of [1, 2])
  test(`M16: memory target check ${pass} detects child drift before publication`, async (t) => {
    const { req, add } = fixture(t);
    const parent = add("a");
    const child = add("b", parent);
    const stable = add("z");
    const store = new MemoryStore();
    const factory = () => withLiveHandoff(store);
    const batch = await preview(req, { factory });
    let checks = 0;
    const check = store.checkTarget.bind(store);
    store.checkTarget = async (metadata) => {
      await check(metadata);
      if (metadata.origin.endsWith(basename(parent)) && ++checks === pass) {
        renameSync(child, child + ".old");
        add("b", parent);
      }
    };
    const result = await execute(batch, { factory });
    assert.equal(checks, pass);
    assert.equal(result.failed, 0, result.error);
    assert.equal(result.skipped, 1);
    assert.equal(result.completed, 1);
    assert.ok(existsSync(parent) && existsSync(child) && !existsSync(stable));
    assert.equal((await store.findParentCandidates([parent, child])).length, 0);
    assert.equal((await store.findParentCandidates([stable])).length, 1);
  });
