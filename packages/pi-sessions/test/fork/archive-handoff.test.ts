import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { buffer } from "node:stream/consumers";
import { LiveSessionHandoff } from "../../src/fork/storage/live-handoff.ts";
import { sessionsRoot } from "../../src/paths.ts";

const body = `{"type":"session","version":3,"id":"abc","cwd":"/work","timestamp":"2025-01-01T00:00:00.000Z"}
{"type":"custom","id":"first","parentId":null,"customType":"plugin","timestamp":"2025-01-01T00:00:01.000Z","extra":{"x":5}}
{"type":"message","id":"second","parentId":"first","timestamp":"2025-01-01T00:00:02.000Z","message":{"role":"user","content":"hello"}}
`;

function fixture(t: TestContext) {
  const old = process.env.PI_CODING_AGENT_DIR;
  const root = mkdtempSync(join(tmpdir(), "pi-handoff-"));
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(sessionsRoot(), "--work--", "a_abc.jsonl");
  const attachment = join(dirname(file), "a_abc", "data");
  mkdirSync(dirname(attachment), { recursive: true });
  writeFileSync(file, body);
  writeFileSync(attachment, "companion");
  const live = new LiveSessionHandoff();
  return { file, attachment, live };
}

test("live streams open on demand and reject changed sources before cleanup", async (t) => {
  const { file, attachment, live } = fixture(t);
  const { payload, cleanup } = live.source(file);
  assert.equal((await buffer(payload.content.open())).toString(), body);
  assert.equal(
    (await buffer(payload.attachments[0]!.open())).toString(),
    "companion",
  );
  writeFileSync(attachment, "changed");
  await assert.rejects(buffer(payload.attachments[0]!.open()), /changed/);
  assert.throws(cleanup, /changed/);
  writeFileSync(file, body + "\n");
  await assert.rejects(buffer(payload.content.open()), /changed/);
  assert.equal(readFileSync(attachment, "utf8"), "changed");
});

test("live install rejects conflicts, traversal and foreign subagent ownership", async (t) => {
  const { file, live, attachment } = fixture(t);
  const source = live.source(file);
  const { payload } = source;
  assert.throws(() => live.target(payload), /existing target/);
  const bytes = await buffer(payload.content.open());
  source.cleanup();
  const content = {
    async *open() {
      yield bytes;
    },
  };
  const invalid = {
    ...payload,
    content,
    attachments: [{ ...content, key: "../escape" }],
  };
  assert.throws(() => live.target(invalid), /Invalid companion/);
  const target = live.target({
    ...payload,
    content,
    attachments: [
      {
        key: "subagent-artifacts/run_meta.json",
        async *open() {
          yield Buffer.from('{"parentSessionId":"other"}');
        },
      },
    ],
  });
  await assert.rejects(target.install(), /ownership/);
  assert.ok(!existsSync(file) && !existsSync(attachment));
});

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withLiveHandoff } from "../../src/fork/storage/handoff.ts";
import { MemoryStore } from "./memory-backend.ts";

const equivalent = `{"type": "session", "version": 3, "id": "abc", "cwd": "/work", "timestamp": "2025-01-01T00:00:00.000Z"}
{"type": "custom", "id": "first", "parentId": null, "customType": "plugin", "timestamp": "2025-01-01T00:00:01.000Z", "extra": { "x": 5 }}
{"type": "message", "id": "second", "parentId": "first", "timestamp": "2025-01-01T00:00:02.000Z", "message": { "role": "user", "content": "hello" }}
`;

test("M05/M06: publication before cleanup, equivalent size-free JSONL installs with all entries", async (t) => {
  const { file, attachment } = fixture(t);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const publish = store.publish.bind(store);
  store.publish = async (...args) => {
    const entry = await publish(...args);
    assert.ok(existsSync(file) && existsSync(attachment));
    return entry;
  };
  const plan = await backend.prepare({ action: "archive", sources: [file] });
  const calls: number[] = [];
  const [item] = await plan.execute({ progress: (n) => calls.push(n) });
  assert.equal(item?.status, "completed");
  assert.deepEqual(calls, [1]);
  assert.ok(!existsSync(file) && !existsSync(attachment));
  const payload = await store.payload(item!.published!);
  assert.equal(payload.content.size, undefined);
  assert.equal((await buffer(payload.content.open())).toString(), body);
  const entry = store.seed(
    {
      metadata: payload.metadata,
      body: Buffer.from(equivalent),
      attachments: new Map([
        [
          payload.attachments[0]!.key,
          await buffer(payload.attachments[0]!.open()),
        ],
      ]),
    },
    item!.published!.key,
  );
  const restore = await backend.prepare({
    action: "restore",
    records: [entry.ref],
  });
  assert.equal((await restore.execute())[0]?.status, "completed");
  const entries = SessionManager.open(file).getEntries();
  assert.deepEqual(
    entries.map((e) => e.id),
    ["first", "second"],
  );
  assert.deepEqual(Reflect.get(entries[0]!, "extra"), { x: 5 });
  assert.equal(readFileSync(attachment, "utf8"), "companion");
  await assert.rejects(store.getSession(entry.ref));
});

test("M13/M14: group conflict and cancellation never clean an uncommitted source", async (t) => {
  const { file } = fixture(t);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  await assert.rejects(
    backend.prepare({ action: "archive", sources: [file, file] }),
    /Conflicting/,
  );
  const controller = new AbortController();
  store.publish = async () => {
    controller.abort();
    throw controller.signal.reason;
  };
  const plan = await backend.prepare({ action: "archive", sources: [file] });
  assert.equal(
    (await plan.execute({ signal: controller.signal }))[0]?.status,
    "failed",
  );
  assert.ok(existsSync(file));
  assert.equal((await store.listSessions().next()).done, true);
});

test("M14/M15: install failure retains archive, cleanup failure retains installed target", async (t) => {
  const { file, attachment, live } = fixture(t);
  const source = live.source(file);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const entry = await store.publish(source.payload);
  source.cleanup();
  const restore = async () =>
    (
      await (
        await backend.prepare({ action: "restore", records: [entry.ref] })
      ).execute()
    )[0]!;
  const original = store.payload.bind(store);
  store.payload = async (ref) => ({
    ...(await original(ref)),
    content: {
      async *open() {
        yield Buffer.from("invalid");
      },
    },
  });
  assert.equal((await restore()).status, "failed");
  assert.ok(!existsSync(file) && !existsSync(attachment));
  await store.getSession(entry.ref);
  store.payload = original;
  store.remove = async () => {
    throw new Error("cleanup failed");
  };
  const result = await restore();
  assert.equal(result.status, "partial");
  assert.deepEqual(result.residuals, [entry.ref.key]);
  assert.equal(readFileSync(file, "utf8"), body);
  assert.equal(readFileSync(attachment, "utf8"), "companion");
});

test("M15: changed local source remains alongside published copy", async (t) => {
  const { file } = fixture(t);
  const store = new MemoryStore();
  const publish = store.publish.bind(store);
  store.publish = async (...args) => {
    const entry = await publish(...args);
    writeFileSync(file, body + "\n");
    return entry;
  };
  const plan = await withLiveHandoff(store).prepare({
    action: "archive",
    sources: [file],
  });
  const [result] = await plan.execute();
  assert.equal(result?.status, "partial");
  assert.deepEqual(result?.residuals, [file]);
  await store.getSession(result!.published!);
  assert.equal(readFileSync(file, "utf8"), body + "\n");
});

test("M13: two live sessions sharing browser artifacts are refused before publication", async (t) => {
  const { file } = fixture(t);
  const second = join(dirname(file), "b_abc.jsonl");
  writeFileSync(second, body);
  const shared = join(
    dirname(file),
    ".pi-agent-browser-artifacts",
    "abc",
    "page",
  );
  mkdirSync(dirname(shared), { recursive: true });
  writeFileSync(shared, "original");
  const store = new MemoryStore();
  let calls = 0;
  store.publish = async () => {
    calls++;
    throw new Error("unexpected publication");
  };
  await assert.rejects(
    withLiveHandoff(store).prepare({
      action: "archive",
      sources: [file, second],
    }),
    /Conflicting live cleanup scope/,
  );
  assert.equal(calls, 0);
  assert.ok(existsSync(file) && existsSync(second));
  assert.equal(readFileSync(shared, "utf8"), "original");
});

test("execution progress cannot replace a prepared cancellation or write guard", async (t) => {
  const { file } = fixture(t);
  const backend = withLiveHandoff(new MemoryStore());
  const request = { action: "archive" as const, sources: [file] };
  const progress = () => {};
  const guarded = await backend.prepare(request, {
    beforeWrite() {
      throw new Error("guarded");
    },
  });
  await assert.rejects(guarded.execute({ progress }), /guarded/);
  assert.ok(existsSync(file));
  const [item] = await (await backend.prepare(request)).execute();
  const ref = item!.published!;
  const controller = new AbortController();
  const plan = await backend.prepare(
    { action: "delete", records: [ref] },
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(plan.execute({ progress }), { name: "AbortError" });
  assert.deepEqual((await backend.getSession(ref)).ref, ref);
});

test("M06: equivalent UTF-8 entries crossing the bounded preview limit still restore", async (t) => {
  const { file } = fixture(t);
  const header = body.split("\n")[0]!;
  const message = (content: string) =>
    JSON.stringify({
      type: "message",
      id: "first",
      message: { role: "user", content },
    });
  const limit = 16 * 1024;
  const bytes =
    limit - 4 - Buffer.byteLength(header + "\n" + message("") + "\n");
  const line = message(
    "你".repeat(Math.floor(bytes / 3)) + "x".repeat(bytes % 3),
  );
  const compact = header + "\n" + line + "\n";
  const expanded = header + "\n" + line.replace(/[:,]/g, "$&  ") + "\n";
  assert.ok(
    Buffer.byteLength(compact) < limit && Buffer.byteLength(expanded) > limit,
  );
  writeFileSync(file, compact);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const [item] = await (
    await backend.prepare({ action: "archive", sources: [file] })
  ).execute();
  const ref = item!.published!;
  const payload = await store.payload(ref);
  assert.equal(payload.metadata.firstEntryId, "first");
  store.payload = async () => ({
    ...payload,
    content: {
      async *open() {
        yield Buffer.from(expanded);
      },
    },
  });
  const [restored] = await (
    await backend.prepare({ action: "restore", records: [ref] })
  ).execute();
  assert.equal(restored?.status, "completed", restored?.error);
  assert.equal(SessionManager.open(file).getEntries()[0]?.id, "first");
  assert.equal(readFileSync(file, "utf8"), expanded);
});

test("M09: logical rename persists through restore without rewriting plugin entries", async (t) => {
  const { file } = fixture(t);
  const original =
    body +
    JSON.stringify({
      type: "session_info",
      id: "old-name",
      parentId: "second",
      timestamp: "2025-01-01T00:00:03.000Z",
      name: "old",
    }) +
    "\n";
  writeFileSync(file, original);
  const backend = withLiveHandoff(new MemoryStore("rename", true));
  const [item] = await (
    await backend.prepare({ action: "archive", sources: [file] })
  ).execute();
  const ref = item!.published!;
  const renamed = await backend.rename!(ref, "new");
  await assert.rejects(backend.getSession(ref));
  assert.equal(renamed.metadata?.name, "new");
  const [restored] = await (
    await backend.prepare({ action: "restore", records: [renamed.ref] })
  ).execute();
  assert.equal(restored?.status, "completed", restored?.error);
  assert.ok(readFileSync(file, "utf8").startsWith(original));
  const session = SessionManager.open(file);
  assert.equal(session.getSessionName(), "new");
  assert.equal(session.getEntries().at(-1)?.parentId, "old-name");
  assert.deepEqual(Reflect.get(session.getEntries()[0]!, "extra"), { x: 5 });
});

test("pending warning cannot hide failed child cleanup and remaining siblings", async () => {
  const { ArchiveGroupError } = await import(
    "../../src/fork/storage/group-result.ts"
  );
  const error = new ArchiveGroupError([
    { source: "root", status: "completed", pendingFailure: "marker denied" },
    {
      source: "child",
      status: "partial",
      stage: "cleanup",
      error: "unlink denied",
      residuals: ["leftover"],
    },
    { source: "sibling", status: "unattempted" },
  ]);
  assert.match(
    error.message,
    /root.*marker denied.*partial: cleanup: child.*unlink denied.*leftover.*unattempted: sibling/,
  );
});
