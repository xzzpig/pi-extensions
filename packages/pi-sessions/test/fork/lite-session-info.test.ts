import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  clearLiteCache,
  hasSessionHeader,
  isSessionFile,
  readFirstEntryId,
  readLiteSessionInfo,
  readLiteSessionInfoSync,
} from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";

test("lite metadata follows the public SDK oracle without retaining a corpus", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-"));
  try {
    const path = join(dir, "fixture.jsonl");
    const lines = [
      {
        type: "session",
        version: 3,
        id: "session-id",
        timestamp: "2025-01-01T00:00:00.000Z",
        cwd: "/tmp",
      },
      {
        type: "message",
        id: "first",
        timestamp: "2025-01-02T00:00:00.000Z",
        message: { role: "user", content: "hello", timestamp: 0 },
      },
      {
        type: "message",
        id: "second",
        timestamp: "2025-01-03T00:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "world" }],
        },
      },
      { type: "session_info", name: " renamed " },
    ];
    writeFileSync(
      path,
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    );
    const [oracle] = await SessionManager.listAll(dir);
    const info = await readLiteSessionInfo(path);
    assert.ok(oracle && info);
    assert.equal(info.id, oracle.id);
    assert.equal(info.cwd, oracle.cwd);
    assert.equal(info.name, oracle.name);
    assert.equal(info.created.getTime(), oracle.created.getTime());
    assert.equal(info.modified.getTime(), oracle.modified.getTime());
    assert.equal(info.messageCount, oracle.messageCount);
    assert.equal(info.firstMessage, oracle.firstMessage);
    assert.equal(info.firstEntryId, "first");
    assert.ok(info.stats.retainedMessageTextChars <= 4096);
    assert.deepEqual(hasSessionHeader(path), {
      kind: "session",
      id: "session-id",
    });
    assert.equal(readFirstEntryId(path), "first");
    const events: ProbeEvent[] = [];
    const restore = setReadProbe((event) => events.push(event));
    try {
      assert.equal(await readLiteSessionInfo(path), info);
    } finally {
      restore();
    }
    assert.equal(events.filter((event) => event.kind === "scan").length, 0);
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid message and headerless files are rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-invalid-"));
  try {
    const path = join(dir, "fixture.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({ type: "message", message: { role: "user", content: "tail" } })}\n`,
    );
    assert.equal(await readLiteSessionInfo(path, { fresh: true }), undefined);
    writeFileSync(
      path,
      `${JSON.stringify({ type: "session", id: "s", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message" })}\n`,
    );
    assert.equal(await readLiteSessionInfo(path, { fresh: true }), undefined);
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lite scanner cancels after an in-flight block without starting another read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-abort-"));
  const controller = new AbortController();
  const events: ProbeEvent[] = [];
  try {
    const path = join(dir, "fixture.jsonl");
    const header = JSON.stringify({
      type: "session",
      id: "s",
      timestamp: "2025-01-01",
    });
    const message = JSON.stringify({
      type: "message",
      id: "m",
      message: { role: "user", content: "x".repeat(200_000) },
    });
    writeFileSync(path, `${header}\n${message}\n`);
    const restore = setReadProbe((event) => {
      events.push(event);
      if (event.kind === "readBlock" && event.bytesRead > 0) controller.abort();
    });
    try {
      await assert.rejects(
        readLiteSessionInfo(path, { fresh: true, signal: controller.signal }),
        { name: "AbortError" },
      );
    } finally {
      restore();
    }
    assert.equal(
      events.filter((event) => event.kind === "readStart").length,
      1,
    );
    assert.equal(
      events.filter((event) => event.kind === "readBlock").length,
      1,
    );
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large previews are bounded, tails are detectable and numeric IDs stay raw", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-large-"));
  try {
    const path = join(dir, "fixture.jsonl");
    const rows = [
      { type: "session", id: 7, timestamp: "bad", cwd: "/tmp" },
      ...Array.from({ length: 150 }, (_, i) => ({
        type: "message",
        id: `e${i}`,
        timestamp: "2025-01-01",
        message: {
          role: i === 0 ? "user" : "assistant",
          content: "世界".repeat(2000),
        },
      })),
    ];
    writeFileSync(
      path,
      `${rows.map((row) => JSON.stringify(row)).join("\n")}\n{"partial"`,
    );
    const info = await readLiteSessionInfo(path, { fresh: true, root: dir });
    assert.ok(info);
    assert.equal(info.id, 7);
    assert.equal(info.messageCount, 150);
    assert.equal(info.firstMessage?.length, 4000);
    assert.equal(info.stats.retainedMessageTextChars, 4000);
    assert.equal(info.uncertifiableTail, true);
    assert.equal(Number.isNaN(info.created.getTime()), true);
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("header probe handles short EOF and oversized first lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-header-"));
  try {
    const path = join(dir, "fixture.jsonl");
    writeFileSync(path, JSON.stringify({ type: "session", id: "s" }));
    assert.deepEqual(hasSessionHeader(path), { kind: "session", id: "s" });
    writeFileSync(
      path,
      JSON.stringify({ type: "session", id: "s", padding: "x".repeat(4096) }) +
        "\n",
    );
    assert.deepEqual(hasSessionHeader(path), { kind: "unknown" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lite raw ids, empty previews and entry-timestamp fallback match the SDK", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-parity-"));
  try {
    const ids = [undefined, null, 7, "7", true, -0];
    for (const [i, id] of ids.entries()) {
      const path = join(dir, `fixture-${i}.jsonl`);
      const header = {
        type: "session",
        timestamp: "2025-01-01T00:00:00Z",
        cwd: "/tmp",
        ...(id === undefined ? {} : { id }),
      };
      const message = {
        type: "message",
        id: "m",
        timestamp: "2025-01-02T00:00:00Z",
        message: { role: "assistant", content: "reply" },
      };
      writeFileSync(
        path,
        `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
      );
      const info = await readLiteSessionInfo(path, { fresh: true });
      assert.ok(info);
      assert.equal(info.id, Object.is(id, -0) ? 0 : id);
      assert.equal(info.firstMessage, undefined);
      assert.equal(info.modified.getTime(), Date.parse(message.timestamp));
    }
    const rows = await SessionManager.listAll(dir);
    assert.equal(rows.length, ids.length);
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lite scanner rejects a later user or assistant message with null content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-null-"));
  try {
    const path = join(dir, "fixture.jsonl");
    const rows = [
      { type: "session", id: "s", timestamp: "2025-01-01" },
      {
        type: "message",
        id: "m1",
        message: { role: "user", content: "preview" },
      },
      {
        type: "message",
        id: "m2",
        message: { role: "assistant", content: null },
      },
    ];
    writeFileSync(
      path,
      `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    assert.equal(await readLiteSessionInfo(path, { fresh: true }), undefined);
    assert.equal((await SessionManager.listAll(dir)).length, 0);
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-fingerprint alias retarget does not reuse the old inode's summary", async () => {
  const { mkdirSync, symlinkSync, unlinkSync, utimesSync } = await import(
    "node:fs"
  );
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-alias-"));
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    const row = (id: string) =>
      `${JSON.stringify({ type: "session", id, timestamp: "2025-01-01" })}\n`;
    const fileA = join(a, "x.jsonl");
    const fileB = join(b, "x.jsonl");
    writeFileSync(fileA, row("A"));
    writeFileSync(fileB, row("B"));
    const time = new Date("2025-04-01T00:00:00.000Z");
    utimesSync(fileA, time, time);
    utimesSync(fileB, time, time);
    const alias = join(dir, "alias");
    symlinkSync(a, alias);
    const path = join(alias, "x.jsonl");
    assert.equal((await readLiteSessionInfo(path, { root: dir }))?.id, "A");
    unlinkSync(alias);
    symlinkSync(b, alias);
    assert.equal((await readLiteSessionInfo(path, { root: dir }))?.id, "B");
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("literal negative zero survives raw JSON parsing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-negative-zero-"));
  try {
    const path = join(dir, "fixture.jsonl");
    writeFileSync(
      path,
      '{"type":"session","id":-0,"timestamp":"2025-01-01"}\n',
    );
    assert.equal(
      Object.is((await readLiteSessionInfo(path, { fresh: true }))?.id, -0),
      true,
    );
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("activity and preview edge cases agree with the SDK", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-oracle-"));
  try {
    const fixtures = [
      [{ type: "session", id: "empty", timestamp: "2025-01-01" }],
      [
        { type: "session", id: "tool", timestamp: "2025-01-01" },
        {
          type: "message",
          id: "m",
          timestamp: "2025-01-04",
          message: { role: "toolResult", content: "ignore" },
        },
      ],
      [
        { type: "session", id: "zero", timestamp: "2025-01-01" },
        {
          type: "message",
          id: "m",
          timestamp: "2025-01-04",
          message: { role: "user", timestamp: 0, content: "zero" },
        },
      ],
      [
        { type: "session", id: "entry", timestamp: "2025-01-01" },
        {
          type: "message",
          id: "m",
          timestamp: "2025-01-04",
          message: { role: "user", content: "entry" },
        },
        { type: "session_info", name: "  " },
      ],
      [
        { type: "session", id: "bad-date", timestamp: "not-a-date" },
        {
          type: "message",
          id: "m",
          timestamp: "bad",
          message: { role: "user", content: "fallback" },
        },
      ],
    ];
    for (const [i, fixture] of fixtures.entries()) {
      const path = join(dir, `${i}.jsonl`);
      writeFileSync(
        path,
        `${fixture.map((row) => JSON.stringify(row)).join("\n")}\n`,
      );
    }
    const oracle = await SessionManager.listAll(dir);
    for (const expected of oracle) {
      const actual = await readLiteSessionInfo(expected.path, { fresh: true });
      assert.ok(actual);
      assert.equal(actual.id, expected.id);
      assert.equal(actual.name, expected.name);
      assert.equal(actual.messageCount, expected.messageCount);
      assert.equal(actual.created.getTime(), expected.created.getTime());
      assert.equal(actual.modified.getTime(), expected.modified.getTime());
      assert.equal(
        actual.firstMessage ?? "(no messages)",
        expected.firstMessage,
      );
    }
    assert.equal(oracle.length, fixtures.length);
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first-entry reader skips blanks, stops at malformed entries and respects its limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-first-entry-"));
  try {
    const path = join(dir, "fixture.jsonl");
    const header = JSON.stringify({
      type: "session",
      id: "s",
      timestamp: "2025-01-01",
    });
    writeFileSync(
      path,
      `${header}\n\n  \n${JSON.stringify({ type: "message", id: "first" })}\n`,
    );
    assert.equal(readFirstEntryId(path), "first");
    writeFileSync(
      path,
      `${header}\n{bad}\n${JSON.stringify({ type: "message", id: "later" })}\n`,
    );
    assert.equal(readFirstEntryId(path), undefined);
    writeFileSync(
      path,
      `${header}\n${JSON.stringify({ type: "message", id: "huge", padding: "x".repeat(4 * 1024 * 1024) })}\n`,
    );
    assert.equal(readFirstEntryId(path), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a valid archive alias cannot scan a file outside its requested root", async () => {
  const { mkdirSync, symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-root-"));
  try {
    const live = join(dir, "live");
    const archive = join(dir, "archive");
    mkdirSync(live);
    mkdirSync(archive);
    const target = join(archive, "x.jsonl");
    writeFileSync(
      target,
      '{"type":"session","id":"x","timestamp":"2025-01-01"}\n',
    );
    const alias = join(live, "x.jsonl");
    symlinkSync(target, alias);
    const events: ProbeEvent[] = [];
    const restore = setReadProbe((event) => events.push(event));
    try {
      assert.equal(
        await readLiteSessionInfo(alias, { fresh: true, root: live }),
        undefined,
      );
    } finally {
      restore();
    }
    assert.equal(
      events.filter((event) => event.kind === "readStart").length,
      0,
    );
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first-entry reader follows SDK-adjacent bounded behavior for a long header", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-long-header-"));
  try {
    const path = join(dir, "fixture.jsonl");
    const header = JSON.stringify({
      type: "session",
      id: "x",
      timestamp: "2025-01-01",
      padding: "x".repeat(17_000),
    });
    writeFileSync(
      path,
      `${header}\n${JSON.stringify({ type: "message", id: "m" })}\n`,
    );
    assert.equal(readFirstEntryId(path), undefined);
    assert.equal(hasSessionHeader(path).kind, "unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aborting an in-flight read discards that block and starts no new reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-inflight-"));
  const controller = new AbortController();
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const events: ProbeEvent[] = [];
  const restore = setReadProbe((event) => events.push(event));
  try {
    const path = join(dir, "fixture.jsonl");
    writeFileSync(
      path,
      '{"type":"session","id":"s","timestamp":"2025-01-01"}\n' +
        " ".repeat(200_000),
    );
    const scan = readLiteSessionInfo(path, {
      fresh: true,
      signal: controller.signal,
      readBlock: async (read) => {
        const result = await read();
        entered();
        await gate;
        return result;
      },
    });
    await started;
    controller.abort();
    release();
    await assert.rejects(scan, { name: "AbortError" });
    assert.equal(
      events.filter((event) => event.kind === "readStart").length,
      1,
    );
    assert.equal(
      events.filter((event) => event.kind === "readBlock").length,
      1,
    );
  } finally {
    restore();
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-file discovery excludes companion transcripts and nested files", async () => {
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const root = join(getAgentDir(), "sessions", "--example--");
  assert.equal(isSessionFile(join(root, "valid.jsonl")), true);
  assert.equal(
    isSessionFile(join(root, "subagent-artifacts", "x_transcript.jsonl")),
    false,
  );
  assert.equal(isSessionFile(join(root, "valid.jsonl.superseded-old")), false);
});

test("retention counter detects a corpus of many separately retained texts", async () => {
  const { MessageTextRetention } = await import(
    "../../src/fork/lite-session-info.ts"
  );
  const tracker = new MessageTextRetention();
  const chunk = "x".repeat(200);
  for (let i = 0; i < 30; i++) tracker.retain(chunk);
  assert.equal(tracker.peak, 6000);
  for (let i = 0; i < 30; i++) tracker.release(chunk);
  tracker.retain("small");
  assert.equal(tracker.peak, 6000);
});

test("excluded cross-tree aliases never start a scan in either direction", async () => {
  const { mkdirSync, symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "scan-excluded-"));
  try {
    const live = join(dir, "live"),
      archive = join(dir, "archive");
    mkdirSync(live);
    mkdirSync(archive);
    for (const [from, to] of [
      [live, archive],
      [archive, live],
    ]) {
      const target = join(to, `target-${from === live ? "l" : "a"}.jsonl`),
        alias = join(from, `alias-${from === live ? "l" : "a"}.jsonl`);
      writeFileSync(target, '{"type":"session","id":"id"}\n');
      symlinkSync(target, alias);
      const events: ProbeEvent[] = [];
      const stop = setReadProbe((e) => events.push(e));
      try {
        assert.equal(
          await readLiteSessionInfo(alias, { root: from }),
          undefined,
        );
        assert.equal(
          events.filter((e) => e.kind === "scan" || e.kind === "readStart")
            .length,
          0,
        );
      } finally {
        stop();
      }
    }
  } finally {
    clearLiteCache();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("lite streaming splitter handles CRLF, blank lines, split UTF-8 and complete or torn tails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-lines-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions");
    mkdirSync(root, { recursive: true });
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "lines-id",
      cwd: "/project",
      timestamp: "2025-01-01T00:00:00Z",
    });
    const beforeContent =
      '{"type":"message","id":"m1","message":{"role":"user","content":"';
    const initialContent = "preview-汉字🙂-";
    const prefixBytes = Buffer.byteLength(`${header}\r\n\r\n`) +
      Buffer.byteLength(beforeContent) +
      Buffer.byteLength(initialContent);
    const pad = 65535 - prefixBytes;
    assert.ok(pad > 0);
    const content =
      `${initialContent}${"a".repeat(pad)}汉字🙂${"b".repeat(70 * 1024)}`;
    const message = `${beforeContent}${content}"}}`;
    const nameLine = JSON.stringify({ type: "session_info", name: " crlf-name " });
    const complete = `${header}\r\n\r\n${message}\r\n${nameLine}\r\n`;
    const noNewline = `${header}\n${message}`;
    const torn = `${header}\n${message}\n{"partial"`;
    const files = [
      [join(root, "complete.jsonl"), complete, false, "crlf-name"],
      [join(root, "no-newline.jsonl"), noNewline, false, undefined],
      [join(root, "torn.jsonl"), torn, true, undefined],
    ] as const;
    for (const [file, text, tornTail, name] of files) {
      writeFileSync(file, text);
      clearLiteCache();
      const syncEvents: ProbeEvent[] = [];
      const stopSync = setReadProbe((event) => syncEvents.push(event));
      let syncInfo;
      try {
        syncInfo = readLiteSessionInfoSync(file, root, { strictIO: true });
      } finally {
        stopSync();
      }
      assert.ok(syncInfo, file);
      assert.equal(syncInfo.messageCount, 1);
      assert.equal(
        syncInfo.firstMessage?.startsWith("preview-汉字🙂-"),
        true,
      );
      assert.equal(syncInfo.uncertifiableTail, tornTail);
      assert.equal(syncInfo.name, name);
      const syncSplits = syncEvents.filter(
        (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
          event.kind === "lineSplit" &&
          event.source === "lite-sync" &&
          event.path === resolve(file),
      );
      assert.ok(syncSplits.length >= 2, `${file}: expected multiple blocks`);
      assert.ok(
        syncSplits.every(
          (event) => event.checkedChars <= event.decodedChars,
        ),
      );
      assert.ok(
        syncSplits.reduce((sum, event) => sum + event.checkedChars, 0) <=
          syncSplits.reduce((sum, event) => sum + event.decodedChars, 0),
      );
      clearLiteCache();
      const asyncEvents: ProbeEvent[] = [];
      const stopAsync = setReadProbe((event) => asyncEvents.push(event));
      let asyncInfo;
      try {
        asyncInfo = await readLiteSessionInfo(file, {
          fresh: true,
          root,
        });
      } finally {
        stopAsync();
      }
      assert.deepEqual(
        asyncInfo && {
          id: asyncInfo.id,
          name: asyncInfo.name,
          messageCount: asyncInfo.messageCount,
          firstMessage: asyncInfo.firstMessage,
          uncertifiableTail: asyncInfo.uncertifiableTail,
        },
        syncInfo && {
          id: syncInfo.id,
          name: syncInfo.name,
          messageCount: syncInfo.messageCount,
          firstMessage: syncInfo.firstMessage,
          uncertifiableTail: syncInfo.uncertifiableTail,
        },
      );
      const asyncSplits = asyncEvents.filter(
        (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
          event.kind === "lineSplit" &&
          event.source === "lite-async" &&
          event.path === resolve(file),
      );
      assert.equal(asyncSplits.length, syncSplits.length);
      assert.ok(
        asyncSplits.every(
          (event) => event.checkedChars <= event.decodedChars,
        ),
      );
    }
  } finally {
    clearLiteCache();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lite streaming scanner rejects an invalid line early without reading later blocks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-lite-early-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const root = join(dir, "sessions");
    mkdirSync(root, { recursive: true });
    const file = join(root, "early.jsonl");
    const header = JSON.stringify({
      type: "session",
      id: "early",
      timestamp: "2025-01-01",
    });
    const invalid = JSON.stringify({
      type: "message",
      id: "bad",
      message: { role: "user", content: null },
    });
    const later = JSON.stringify({
      type: "message",
      id: "later",
      message: { role: "assistant", content: "y".repeat(200_000) },
    });
    writeFileSync(file, `${header}\n${invalid}\n${later}\n`);
    for (const mode of ["sync", "async"] as const) {
      clearLiteCache();
      const events: ProbeEvent[] = [];
      const stop = setReadProbe((event) => events.push(event));
      let info;
      try {
        info =
          mode === "sync"
            ? readLiteSessionInfoSync(file, root, { strictIO: true })
            : await readLiteSessionInfo(file, { fresh: true, root });
      } finally {
        stop();
      }
      assert.equal(info, undefined, mode);
      assert.equal(
        events.filter(
          (event) =>
            event.kind === "readBlock" && event.path === resolve(file),
        ).length,
        1,
        mode,
      );
      const splits = events.filter(
        (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
          event.kind === "lineSplit" &&
          event.source === (mode === "sync" ? "lite-sync" : "lite-async"),
      );
      assert.ok(splits.length > 0, mode);
      assert.ok(
        splits.every((event) => event.checkedChars <= event.decodedChars),
        mode,
      );
    }
  } finally {
    clearLiteCache();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
