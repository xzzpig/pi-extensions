import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeFileAtomic } from "../../src/fork/atomic-write.ts";
import {
  noteRead,
  setReadProbe,
  type ProbeEvent,
} from "../../src/fork/io-probe.ts";

test("atomic writes replace a file and leave no temporary sibling", () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-atomic-"));
  try {
    const path = join(dir, "metadata.json");
    writeFileAtomic(path, "first");
    writeFileAtomic(path, "second");
    assert.equal(readFileSync(path, "utf8"), "second");
    assert.deepEqual(readdirSync(dir), ["metadata.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("probe distinguishes attempts, issued reads and completed byte counts", () => {
  const events: ProbeEvent[] = [];
  const restore = setReadProbe((event) => events.push(event));
  try {
    noteRead({ path: "a", kind: "scan", requestId: "r", scanId: "s" });
    noteRead({ path: "a", kind: "readStart", requestId: "r", scanId: "s" });
    noteRead({
      path: "a",
      kind: "readBlock",
      requestId: "r",
      scanId: "s",
      bytesRead: 17,
    });
    noteRead({ path: "a", kind: "firstEntry", offset: 0, length: 64 });
    assert.deepEqual(
      events.map((event) => event.kind),
      ["scan", "readStart", "readBlock", "firstEntry"],
    );
  } finally {
    restore();
  }
});
