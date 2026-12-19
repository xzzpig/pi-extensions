import test from "node:test";
import assert from "node:assert/strict";
import { parseBatch } from "../../src/fork/batch-archive/time.ts";
test("local midnight and elapsed hours across DST", () => {
  process.env.TZ = "America/New_York";
  const now = Date.parse("2024-03-11T00:00:00");
  assert.deepEqual(parseBatch("2024-02-29 --all"), {
    cutoff: Date.parse("2024-02-29T05:00Z"),
    all: true,
  });
  for (const v of ["24h", "1d"])
    assert.equal(parseBatch(v, now).cutoff, Date.parse("2024-03-10T04:00Z"));
  assert.equal(parseBatch("2w", now).cutoff, now - 336 * 3600000);
  for (const v of [
    "",
    "before 1w",
    "older 2d",
    "--all",
    "0h",
    "1d2h",
    "2025-02-29",
    "2024-01-01T00:00",
    "1m",
    "1d extra",
    "99999999999999w",
  ])
    assert.throws(() => parseBatch(v));
});
