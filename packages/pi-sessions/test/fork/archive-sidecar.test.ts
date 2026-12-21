import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  hydrateSidecar,
  readSidecar,
  rebuildSidecar,
  rebuildSidecarSync,
  sidecarPath,
} from "../../src/fork/archive-sidecar.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";

function env(): { dir: string; old: string | undefined } {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return { dir, old };
}
function cleanup(dir: string, old: string | undefined): void {
  clearLiteCache();
  if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = old;
  rmSync(dir, { recursive: true, force: true });
}
function seed(file: string, id: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hello" } })}\n`,
  );
}

test("archive alias writes and reads the sidecar at the physical target", async () => {
  const { dir, old } = env();
  try {
    const file = join(dir, "sessions-archive", "B", "x.jsonl"),
      alias = join(dir, "sessions-archive", "A", "y.jsonl");
    seed(file, "id");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(file, alias);
    const result = await rebuildSidecar(alias, {
      archivedAt: "2025-06-01T00:00:00Z",
    });
    assert.equal(result.status, "written");
    assert.equal(
      sidecarPath(alias),
      join(dir, "sessions-archive", "B", "x.meta.json"),
    );
    assert.equal(
      existsSync(join(dir, "sessions-archive", "A", "y.meta.json")),
      false,
    );
    const sidecar = readSidecar(alias);
    assert.ok(sidecar);
    assert.equal(sidecar.archivedAt, "2025-06-01T00:00:00.000Z");
    assert.equal(hydrateSidecar(alias, sidecar).firstMessage, "hello");
  } finally {
    cleanup(dir, old);
  }
});

test("raw ID values including missing, null, boolean, numeric and negative zero round trip", async () => {
  const { dir, old } = env();
  try {
    for (const [index, id] of [undefined, null, true, 7, "7", -0].entries()) {
      const file = join(dir, "sessions-archive", "A", `${index}.jsonl`);
      seed(file, id);
      if (Object.is(id, -0))
        writeFileSync(
          file,
          '{"type":"session","version":3,"id":-0,"cwd":"/project","timestamp":"2025-01-01"}\n',
        );
      assert.equal((await rebuildSidecar(file)).status, "written");
      const data = readSidecar(file);
      assert.ok(data);
      assert.ok(Object.is(hydrateSidecar(file, data).id, id));
    }
  } finally {
    cleanup(dir, old);
  }
});

test("malformed, missing-required, invalid-typed and stale sidecars are rejected", async () => {
  const { dir, old } = env();
  try {
    const file = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(file, "id");
    await rebuildSidecar(file);
    const side = sidecarPath(file),
      original = JSON.parse(readFileSync(side, "utf8"));
    for (const bad of [
      "{",
      JSON.stringify({ ...original, firstEntryId: undefined }),
      JSON.stringify({ ...original, name: 42 }),
      JSON.stringify({ ...original, idPresent: false, id: 7 }),
      JSON.stringify({ ...original, idNegativeZero: true, id: 7 }),
    ]) {
      writeFileSync(side, bad);
      assert.equal(readSidecar(file), undefined);
    }
    writeFileSync(side, JSON.stringify(original));
    utimesSync(file, new Date("2030-01-01"), new Date("2030-01-01"));
    assert.equal(readSidecar(file), undefined);
    rmSync(file);
    assert.equal(readSidecar(file), undefined);
  } finally {
    cleanup(dir, old);
  }
});

test("invalid dates remain valid sidecar values and archivedAt falls back to mtime", async () => {
  const { dir, old } = env();
  try {
    const file = join(dir, "sessions-archive", "A", "x.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      '{"type":"session","version":3,"id":"id","cwd":"/project","timestamp":"invalid"}\n{"type":"message","id":"m","message":{"role":"user","content":"hello","timestamp":8640000000000001}}\n',
    );
    const result = await rebuildSidecar(file);
    assert.equal(result.status, "written");
    assert.equal(result.sidecar?.created, null);
    assert.equal(result.sidecar?.modified, null);
    assert.ok(result.sidecar?.archivedAt);
    const data = readSidecar(file);
    assert.ok(data);
    const hydrated = hydrateSidecar(file, data);
    assert.ok(Number.isNaN(hydrated.created.getTime()));
    assert.ok(Number.isNaN(hydrated.modified.getTime()));
  } finally {
    cleanup(dir, old);
  }
});

test("legacy date is trusted only for a matching string ID and a non-stale timestamp", async () => {
  const { dir, old } = env();
  try {
    const root = join(dir, "sessions-archive"),
      index = join(root, "index.json"),
      file = join(root, "A", "x.jsonl");
    seed(file, "id");
    utimesSync(file, new Date("2024-01-01"), new Date("2024-01-01"));
    const entry = (id: unknown, archivedAt: string) =>
      JSON.stringify({ "A/x.jsonl": { id, archivedAt } });
    for (const [id, date, trusted] of [
      ["id", "2025-02-01T00:00:00Z", true],
      ["other", "2025-02-01T00:00:00Z", false],
      [undefined, "2025-02-01T00:00:00Z", false],
      ["id", "2023-01-01T00:00:00Z", false],
    ] as const) {
      rmSync(sidecarPath(file), { force: true });
      const indexText = entry(id, date);
      writeFileSync(index, indexText);
      const result = await rebuildSidecar(file);
      assert.equal(result.status, "written");
      assert.equal(
        result.sidecar?.archivedAt === "2025-02-01T00:00:00.000Z",
        trusted,
      );
      assert.equal(readFileSync(index, "utf8"), indexText);
    }
  } finally {
    cleanup(dir, old);
  }
});

test("one unstable scan retries and two unstable scans remain visible without a sidecar", async () => {
  const { appendFileSync } = await import("node:fs"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const { dir, old } = env();
  try {
    const file = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(file, "id");
    let scans = 0;
    const stop = setReadProbe((e) => {
      if (e.path === file && e.kind === "scan") scans++;
    });
    try {
      let changed = 0;
      const once = await rebuildSidecar(file, {
        readBlock: async (read) => {
          const n = await read();
          if (n > 0 && changed === 0) {
            changed++;
            appendFileSync(file, '{"type":"session_info","name":"new"}\n');
          }
          return n;
        },
      });
      assert.equal(scans, 2);
      assert.equal(once.status, "written");
      assert.ok(readSidecar(file));
      rmSync(sidecarPath(file));
      scans = 0;
      let last = 0;
      const twice = await rebuildSidecar(file, {
        readBlock: async (read) => {
          const n = await read();
          if (n > 0 && scans > last) {
            last = scans;
            appendFileSync(
              file,
              `{"type":"session_info","name":"n${scans}"}\n`,
            );
          }
          return n;
        },
      });
      assert.equal(scans, 2);
      assert.equal(twice.status, "pending");
      assert.ok(twice.info);
      assert.equal(existsSync(sidecarPath(file)), false);
    } finally {
      stop();
    }
  } finally {
    cleanup(dir, old);
  }
});

test("a malformed message is rejected without writing a sidecar", async () => {
  const { dir, old } = env();
  try {
    const file = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(file, "id");
    writeFileSync(file, `${readFileSync(file, "utf8")}{"type":"message"}\n`);
    assert.equal((await rebuildSidecar(file)).status, "rejected");
    assert.equal(existsSync(sidecarPath(file)), false);
  } finally {
    cleanup(dir, old);
  }
});

test("metadata symlinks into the live tree are never opened and sidecars self-heal", async () => {
  const { syncBuiltinESMExports } = await import("node:module"),
    fs = (await import("node:fs")).default;
  const { dir, old } = env();
  const original = fs.openSync;
  let foreignOpens = 0;
  try {
    const file = join(dir, "sessions-archive", "A", "x.jsonl"),
      live = join(dir, "sessions", "B", "secret.jsonl"),
      index = join(dir, "sessions-archive", "index.json");
    seed(file, "archived");
    seed(live, "live");
    const before = readFileSync(live, "utf8");
    symlinkSync(live, sidecarPath(file));
    symlinkSync(live, index);
    fs.openSync = ((path: import("node:fs").PathLike, ...args: unknown[]) => {
      if (String(path) === live) foreignOpens++;
      return (original as Function)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    assert.equal(readSidecar(file), undefined);
    assert.equal((await rebuildSidecar(file)).status, "written");
    assert.ok(readSidecar(file));
    assert.equal(foreignOpens, 0);
    assert.equal(readFileSync(live, "utf8"), before);
  } finally {
    fs.openSync = original;
    syncBuiltinESMExports();
    cleanup(dir, old);
  }
});

test("sidecar installation rejects a same-fingerprint file replacement", async () => {
  const { renameSync, statSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const { dir, old } = env();
  try {
    const file = join(dir, "sessions-archive", "A", "x.jsonl"),
      other = join(dir, "sessions-archive", "A", "replacement.jsonl");
    seed(file, "old");
    seed(other, "new");
    const fixed = new Date("2024-01-01T00:00:00Z");
    utimesSync(file, fixed, fixed);
    utimesSync(other, fixed, fixed);
    assert.equal(statSync(file).size, statSync(other).size);
    assert.equal(statSync(file).mtimeMs, statSync(other).mtimeMs);
    let replaced = false;
    const stop = setGuardProbe((e) => {
      if (!replaced && e.kind === "sidecar-before-install" && e.path === file) {
        replaced = true;
        renameSync(file, `${file}.old`);
        renameSync(other, file);
      }
    });
    try {
      const result = await rebuildSidecar(file);
      assert.equal(replaced, true);
      assert.equal(result.status, "rejected");
      assert.equal(readSidecar(file), undefined);
    } finally {
      stop();
    }
  } finally {
    cleanup(dir, old);
  }
});

test("sidecars round-trip diverse listable sessions and skip syntax errors", async () => {
  const { dir, old } = env();
  try {
    const headers = [
      {
        type: "session",
        version: 3,
        id: "empty",
        cwd: "/project",
        timestamp: "bad",
      },
      {
        type: "session",
        version: 3,
        id: "tool",
        cwd: "/project",
        timestamp: "2025-01-01",
      },
      {
        type: "session",
        version: 3,
        id: "named",
        cwd: "/project",
        timestamp: "2025-01-01",
      },
    ];
    const extras = [
      "",
      `${JSON.stringify({ type: "message", id: "t", message: { role: "toolResult", content: "ignored" } })}\n`,
      `{invalid\n${JSON.stringify({ type: "session_info", name: "  [ARCHIVE] title  " })}\n${JSON.stringify({ type: "message", id: "u", message: { role: "user", content: "x".repeat(5000) } })}\n`,
    ];
    for (const [i, header] of headers.entries()) {
      const file = join(dir, "sessions-archive", "A", `${i}.jsonl`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(header)}\n${extras[i]}`);
      const result = await rebuildSidecar(file);
      assert.equal(result.status, "written");
      const sidecar = readSidecar(file);
      assert.ok(sidecar);
      const raw = hydrateSidecar(file, sidecar);
      assert.equal(raw.id, header.id);
      assert.equal(raw.messageCount, i === 0 ? 0 : 1);
      if (i < 2) assert.equal(sidecar.firstMessage, null);
      else {
        assert.equal(sidecar.name, "[ARCHIVE] title");
        assert.equal(raw.firstMessage?.length, 4096);
      }
    }
  } finally {
    cleanup(dir, old);
  }
});

test("retargeting a sidecar directory during installation never overwrites the replacement", async () => {
  const { renameSync } = await import("node:fs"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const { dir, old } = env();
  try {
    const root = join(dir, "sessions-archive"),
      file = join(root, "B", "x.jsonl"),
      other = join(root, "C", "x.jsonl");
    seed(file, "old");
    seed(other, "new");
    const fixed = new Date("2024-01-01T00:00:00Z");
    utimesSync(file, fixed, fixed);
    utimesSync(other, fixed, fixed);
    const marker = join(root, "C", "x.meta.json");
    writeFileSync(marker, '{"unrelated":true}');
    let switched = false;
    const stop = setGuardProbe((e) => {
      if (!switched && e.kind === "sidecar-before-install" && e.path === file) {
        switched = true;
        renameSync(join(root, "B"), join(root, "old-B"));
        symlinkSync(join(root, "C"), join(root, "B"));
      }
    });
    try {
      assert.equal((await rebuildSidecar(file)).status, "rejected");
      assert.equal(switched, true);
      assert.equal(readFileSync(marker, "utf8"), '{"unrelated":true}');
    } finally {
      stop();
    }
  } finally {
    cleanup(dir, old);
  }
});

test("rebuilding one sidecar does not scan its neighbors or mutate the legacy index", async () => {
  const { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const { dir, old } = env();
  try {
    const root = join(dir, "sessions-archive"),
      a = join(root, "A", "a.jsonl"),
      b = join(root, "A", "b.jsonl"),
      index = join(root, "index.json");
    seed(a, "a");
    seed(b, "b");
    writeFileSync(index, '{"unrelated":true}');
    const seen: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "scan") seen.push(e.path);
    });
    try {
      assert.equal((await rebuildSidecar(a)).status, "written");
      assert.deepEqual(seen, [a]);
      assert.equal(existsSync(sidecarPath(b)), false);
      assert.equal(readFileSync(index, "utf8"), '{"unrelated":true}');
    } finally {
      stop();
    }
  } finally {
    cleanup(dir, old);
  }
});

test("numeric raw ID never inherits a string legacy index identity", async () => {
  const { dir, old } = env();
  try {
    const root = join(dir, "sessions-archive"),
      file = join(root, "A", "x.jsonl");
    seed(file, 7);
    utimesSync(file, new Date("2024-01-01"), new Date("2024-01-01"));
    writeFileSync(
      join(root, "index.json"),
      JSON.stringify({
        "A/x.jsonl": { id: "7", archivedAt: "2025-02-01T00:00:00.000Z" },
      }),
    );
    const result = await rebuildSidecar(file);
    assert.equal(result.status, "written");
    assert.equal(result.sidecar?.id, 7);
    assert.notEqual(result.sidecar?.archivedAt, "2025-02-01T00:00:00.000Z");
  } finally {
    cleanup(dir, old);
  }
});

test("sidecars round-trip lite timestamp fallback, whitespace names and preview boundaries", async () => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
    { readLiteSessionInfo } = await import(
      "../../src/fork/lite-session-info.ts"
    );
  const { dir, old } = env();
  try {
    const base = join(dir, "sessions-archive", "A");
    mkdirSync(base, { recursive: true });
    const fixtures = [
      [
        {
          type: "session",
          version: 3,
          id: "empty",
          cwd: "/project",
          timestamp: "2025-01-01",
        },
      ],
      [
        {
          type: "session",
          version: 3,
          id: "entry",
          cwd: "/project",
          timestamp: "2025-01-01",
        },
        {
          type: "message",
          id: "m",
          timestamp: "2025-01-04",
          message: { role: "user", content: "entry" },
        },
        { type: "session_info", name: "  " },
      ],
      [
        {
          type: "session",
          version: 3,
          id: "zero",
          cwd: "/project",
          timestamp: "2025-01-01",
        },
        {
          type: "message",
          id: "m",
          timestamp: "2025-01-04",
          message: { role: "user", timestamp: 0, content: "x".repeat(4096) },
        },
      ],
      [
        {
          type: "session",
          version: 3,
          id: "long",
          cwd: "/project",
          timestamp: "bad",
        },
        {
          type: "message",
          id: "m",
          timestamp: "bad",
          message: { role: "user", content: "x".repeat(4097) },
        },
      ],
    ];
    for (const [i, rows] of fixtures.entries()) {
      const path = join(base, `${i}.jsonl`);
      writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const lite = await readLiteSessionInfo(path, {
        fresh: true,
        root: join(dir, "sessions-archive"),
      });
      assert.ok(lite);
      assert.equal((await rebuildSidecar(path)).status, "written");
      const sidecar = readSidecar(path);
      assert.ok(sidecar);
      const hydrated = hydrateSidecar(path, sidecar);
      const sdk = (await SessionManager.listAll(base)).find(
        (r) => r.path === path,
      )!;
      assert.ok(sdk);
      assert.equal(hydrated.id, lite.id);
      assert.equal(hydrated.name, lite.name);
      assert.equal(hydrated.messageCount, sdk.messageCount);
      assert.equal(hydrated.created.getTime(), sdk.created.getTime());
      assert.equal(hydrated.modified.getTime(), sdk.modified.getTime());
      assert.equal(hydrated.firstMessage, lite.firstMessage);
      assert.ok((hydrated.firstMessage?.length ?? 0) <= 4096);
    }
  } finally {
    cleanup(dir, old);
  }
});


test("long multi-block archive scans certify linearly and torn tails stay pending", async () => {
  const { dir, old } = env();
  try {
    const base = join(dir, "sessions-archive", "A");
    mkdirSync(base, { recursive: true });
    const file = join(base, "long.jsonl");
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "long-id",
      cwd: "/project",
      timestamp: "2025-01-01",
    });
    const beforeContent =
      '{"type":"message","id":"m","message":{"role":"user","content":"';
    const initial = "preview-汉字🙂-";
    const prefixBytes =
      Buffer.byteLength(`${header}\r\n`) +
      Buffer.byteLength(beforeContent) +
      Buffer.byteLength(initial);
    const pad = 65535 - prefixBytes;
    assert.ok(pad > 0);
    const content = `${initial}${"a".repeat(pad)}汉字🙂${"b".repeat(200 * 1024)}`;
    writeFileSync(file, `${header}\r\n${beforeContent}${content}"}}\r\n`);

    const asyncEvents: ProbeEvent[] = [];
    let stop = setReadProbe((event) => asyncEvents.push(event));
    let result;
    try {
      result = await rebuildSidecar(file);
    } finally {
      stop();
    }
    assert.equal(result.status, "written");
    assert.equal(result.info?.messageCount, 1);
    const sidecar = readSidecar(file);
    assert.ok(sidecar);
    const hydrated = hydrateSidecar(file, sidecar);
    assert.equal(hydrated.firstMessage?.startsWith("preview-汉字🙂-"), true);
    assert.equal(hydrated.messageCount, 1);
    const asyncSplits = asyncEvents.filter(
      (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
        event.kind === "lineSplit" && event.source === "lite-async",
    );
    assert.ok(asyncSplits.length >= 4);
    assert.ok(
      asyncSplits.every((event) => event.checkedChars <= event.decodedChars),
    );
    assert.ok(
      asyncSplits.reduce((sum, event) => sum + event.checkedChars, 0) <=
        asyncSplits.reduce((sum, event) => sum + event.decodedChars, 0),
    );

    rmSync(sidecarPath(file));
    const syncEvents: ProbeEvent[] = [];
    stop = setReadProbe((event) => syncEvents.push(event));
    try {
      result = rebuildSidecarSync(file);
    } finally {
      stop();
    }
    assert.equal(result.status, "written");
    const syncSplits = syncEvents.filter(
      (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
        event.kind === "lineSplit" && event.source === "lite-sync",
    );
    assert.ok(syncSplits.length >= 4);
    assert.ok(
      syncSplits.every((event) => event.checkedChars <= event.decodedChars),
    );

    const torn = join(base, "torn.jsonl");
    writeFileSync(
      torn,
      `${header}\n${beforeContent}${content}"}}\n{"partial"`,
    );
    const pending = await rebuildSidecar(torn);
    assert.equal(pending.status, "pending");
    assert.equal(existsSync(sidecarPath(torn)), false);
  } finally {
    cleanup(dir, old);
  }
});
