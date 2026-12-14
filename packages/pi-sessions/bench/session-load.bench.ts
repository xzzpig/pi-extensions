import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { loadSessions } from "../src/sessions.ts";
import { cwdDirName } from "../src/paths.ts";
import type { Scope, SessionRecord } from "../src/types.ts";
import { clearLiteCache } from "../src/fork/lite-session-info.ts";
import {
  rebuildSidecarSync,
  readSidecar,
  sidecarPath,
  writeSidecar,
} from "../src/fork/archive-sidecar.ts";
import { SessionCatalog } from "../src/fork/session-catalog.ts";
import {
  FullTextStore,
  FullTextCapabilityError,
  canFullText,
} from "../src/fork/full-text.ts";
import { setReadProbe, type ProbeEvent } from "../src/fork/io-probe.ts";

const packageDir = resolve(import.meta.dirname, ".."),
  baselineRoot = join(packageDir, ".baseline"),
  baselineLoader = join(baselineRoot, "packages/pi-sessions/src/sessions.ts"),
  forkLoader = join(packageDir, "src/sessions.ts"),
  cwd = "/project",
  commit = "5f49f02df6aa4fc99d3828e9adea6429b11b3251";
const args = process.argv.slice(2);
if (
  args.length !== 0 &&
  (args.length !== 2 ||
    args[0] !== "--only" ||
    !["fork", "baseline"].includes(args[1]!))
)
  throw new Error("Usage: session-load.bench.ts [--only fork|baseline]");
const only = args.length ? (args[1] as "fork" | "baseline") : undefined;
if (only !== "fork") {
  execFileSync("bash", [join(packageDir, "scripts/setup-baseline.sh")], {
    stdio: "inherit",
  });
  assert.equal(
    execFileSync("git", ["-C", baselineRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
    commit,
  );
  assert.equal(
    execFileSync(
      "git",
      [
        "-C",
        baselineRoot,
        "status",
        "--porcelain",
        "--",
        "packages/pi-sessions",
      ],
      { encoding: "utf8" },
    ).trim(),
    "",
  );
}
function sdk(loader: string): { path: string; version: string } {
  let dir = dirname(loader);
  while (true) {
    const file = join(
      dir,
      "node_modules/@earendil-works/pi-coding-agent/package.json",
    );
    if (existsSync(file))
      return {
        path: realpathSync(dirname(file)),
        version: JSON.parse(readFileSync(file, "utf8")).version,
      };
    if (dir === parse(dir).root) throw Error(`SDK unavailable for ${loader}`);
    dir = dirname(dir);
  }
}
const forkSdk = sdk(forkLoader),
  baseSdk = only === "fork" ? undefined : sdk(baselineLoader);
if (baseSdk) assert.deepEqual(forkSdk, baseSdk);
assert.equal(forkSdk.version, "1.4.0");
if (only !== "baseline" && !canFullText()) {
  await assert.rejects(
    new FullTextStore().scan({} as SessionRecord),
    FullTextCapabilityError,
  );
  throw new Error(
    "Full benchmark requires Linux safe descriptor capability; explicit refusal verified",
  );
}
const baseline =
  only === "fork"
    ? undefined
    : await import(pathToFileURL(baselineLoader).href);
const tmp = mkdtempSync(join(tmpdir(), "pi-sessions-bench-")),
  oldAgent = process.env.PI_CODING_AGENT_DIR;
const fixed = new Date("2025-01-01T00:00:00Z");
type Side = "baseline" | "fork";
interface Cohort {
  live: string[];
  archive: string[];
  big?: string;
}
interface Measurement {
  phase: string;
  side: Side;
  scope: Scope;
  filter: string;
  firstBatchMs: number | null;
  completeMs: number;
  heapDelta: number;
  rssDelta: number;
  maxRssKb: number;
  rows: number;
  scanEvents: number;
  fullBytes?: number;
  fullMs?: number;
}
const measurements: Measurement[] = [];
function pathIn(
  root: string,
  tree: string,
  slug: string,
  name: string,
): string {
  return join(root, tree, slug, `${name}.jsonl`);
}
function seedPhase(
  root: string,
  opts: { sidecars: "none" | "all"; big?: boolean },
): Cohort {
  process.env.PI_CODING_AGENT_DIR = root;
  const here = cwdDirName(cwd),
    other = cwdDirName("/other"),
    live: string[] = [],
    archive: string[] = [];
  for (const [tree, paths] of [
    ["sessions", live],
    ["sessions-archive", archive],
  ] as const)
    for (const [slug, count] of [
      [here, 4],
      [other, 3],
    ] as const) {
      const parent = pathIn(root, tree, slug, `${tree}-0`);
      for (let i = 0; i < count; i++) {
        const file = pathIn(root, tree, slug, `${tree}-${i}`);
        mkdirSync(dirname(file), { recursive: true });
        const id = `${tree}-${slug}-${i}`,
          header = {
            type: "session",
            version: 3,
            id,
            cwd: slug === here ? cwd : "/other",
            timestamp: fixed.toISOString(),
            ...(i === 1 ? { parentSession: parent } : {}),
          },
          msg = {
            type: "message",
            id: i === 1 ? "entry-0" : `entry-${i}`,
            message: { role: "user", content: `title ${id}` },
          },
          tail = {
            type: "message",
            id: `tail-${i}`,
            message: { role: "assistant", content: `middle search body ${id}` },
          };
        writeFileSync(
          file,
          `${JSON.stringify(header)}\n${JSON.stringify(msg)}\n${JSON.stringify(tail)}\n`,
        );
        utimesSync(file, fixed, fixed);
        paths.push(file);
      }
    }
  let big: string | undefined;
  if (opts.big) {
    big = pathIn(root, "sessions-archive", here, "big");
    mkdirSync(dirname(big), { recursive: true });
    const fd = openSync(big, "w");
    try {
      writeSync(
        fd,
        `${JSON.stringify({ type: "session", version: 3, id: "big", cwd, timestamp: fixed.toISOString() })}\n${JSON.stringify({ type: "message", id: "m0", message: { role: "user", content: "title-big" } })}\n`,
      );
      const block = `${JSON.stringify({ type: "message", id: "large", message: { role: "assistant", content: "x".repeat(1024 * 1024) } })}\n`;
      for (let i = 0; i < 200; i++) writeSync(fd, block);
    } finally {
      closeSync(fd);
    }
    utimesSync(big, fixed, fixed);
    assert.ok(statSync(big).size >= 200 * 1024 * 1024);
    archive.push(big);
  }
  if (opts.sidecars === "all")
    for (const file of archive) {
      if (file === big) {
        const s = statSync(file);
        writeSidecar(file, {
          version: 1,
          id: "big",
          idPresent: true,
          idNegativeZero: false,
          name: null,
          cwd,
          parentSessionPath: null,
          parentPresent: false,
          firstEntryId: "m0",
          firstMessage: "title-big",
          created: fixed.toISOString(),
          modified: fixed.toISOString(),
          archivedAt: fixed.toISOString(),
          messageCount: 201,
          jsonl: { size: s.size, mtimeMs: s.mtimeMs, dev: s.dev, ino: s.ino },
        });
      } else assert.equal(rebuildSidecarSync(file).status, "written");
      assert.ok(readSidecar(file));
    }
  else
    for (const file of archive)
      assert.equal(existsSync(sidecarPath(file)), false);
  return { live, archive, big };
}
function selected(paths: string[], root: string, scope: Scope): string[] {
  return scope === "all"
    ? paths
    : paths.filter((p) =>
        relative(
          join(
            root,
            p.includes("/sessions-archive/") ? "sessions-archive" : "sessions",
          ),
          p,
        ).startsWith(`${cwdDirName(cwd)}/`),
      );
}
function normalized(
  rows: SessionRecord[],
  root: string,
  side: Side,
): unknown[] {
  return rows
    .map((r) => ({
      path: relative(root, r.info.path),
      rawId: side === "fork" ? r.rawId : r.info.id,
      name: r.info.name ?? null,
      messageCount: r.info.messageCount,
      parent: r.info.parentSessionPath
        ? relative(root, resolve(r.info.parentSessionPath))
        : null,
      relation: r.relation ?? null,
      created: Number.isNaN(r.info.created.getTime())
        ? "invalid"
        : r.info.created.toISOString(),
      title: r.info.firstMessage.slice(0, 4096),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}
async function run(
  side: Side,
  scope: Scope,
  phase: string,
  root: string,
  cohort: Cohort,
  filter: "all" | "active" = "all",
  warm = false,
): Promise<{ rows: SessionRecord[]; events: ProbeEvent[] }> {
  process.env.PI_CODING_AGENT_DIR = root;
  if (!warm && side === "fork") clearLiteCache();
  const events: ProbeEvent[] = [],
    stop = setReadProbe((e) => events.push(e));
  const memory = process.memoryUsage(),
    start = performance.now();
  let first: number | null = null;
  try {
    const progress = (rows: SessionRecord[]) => {
      if (first === null && rows.length) first = performance.now() - start;
    };
    const rows: SessionRecord[] =
      side === "baseline"
        ? await baseline!.loadSessions(scope, cwd, { onProgress: progress })
        : await loadSessions(scope, cwd, {
            catalog: new SessionCatalog(),
            sources: filter === "active" ? ["live"] : ["live", "archive"],
            archiveFilter: filter,
            onProgress: progress,
          });
    const elapsed = performance.now() - start;
    assert.notEqual(
      first,
      null,
      `${phase} ${side} ${scope}: no nonempty progress`,
    );
    const scans = events.filter((e) => e.kind === "scan");
    if (side === "fork" && !warm) {
      const expected = selected(
        filter === "active"
          ? cohort.live
          : phase === "archive-sidecar" ||
              phase === "first-batch" ||
              phase === "complete"
            ? cohort.live
            : [...cohort.live, ...cohort.archive],
        root,
        scope,
      );
      for (const file of expected)
        assert.ok(
          scans.some((e) => e.path === file),
          `${phase}/${scope} did not cold-scan ${file}`,
        );
    }
    for (const e of events)
      if (e.kind === "firstEntry")
        assert.ok(e.offset + e.length <= 4 * 1024 * 1024);
    if (phase === "archive-sidecar") {
      for (const file of selected(cohort.archive, root, scope)) {
        assert.equal(scans.filter((e) => e.path === file).length, 0);
        const sidecar = readSidecar(file);
        assert.ok(sidecar);
        const row = rows.find((r) => r.info.path === file);
        assert.ok(row);
        const slug = parse(dirname(file)).base;
        const index = Number(parse(file).name.split("-").at(-1));
        const id =
          file === cohort.big ? "big" : `sessions-archive-${slug}-${index}`;
        assert.equal(row.rawId, id);
        assert.equal(row.info.cwd, slug === cwdDirName(cwd) ? cwd : "/other");
        assert.equal(
          row.titleText,
          file === cohort.big ? "title-big" : `title ${id}`,
        );
        assert.equal(row.info.messageCount, file === cohort.big ? 201 : 2);
        assert.equal(row.info.name ?? null, null);
        assert.equal(row.info.created.toISOString(), fixed.toISOString());
        assert.equal(row.info.modified.toISOString(), fixed.toISOString());
        assert.equal(row.archiveDate?.toISOString(), sidecar.archivedAt);
        const expectedParent =
          file !== cohort.big && index === 1
            ? pathIn(root, "sessions-archive", slug, "sessions-archive-0")
            : undefined;
        assert.equal(row.info.parentSessionPath ?? undefined, expectedParent);
        assert.equal(row.relation ?? null, expectedParent ? "fork" : null);
      }
    }
    if (phase === "archive-migrate")
      for (const file of selected(cohort.archive, root, scope)) {
        assert.ok(scans.some((e) => e.path === file));
        assert.ok(readSidecar(file));
      }
    let fullBytes: number | undefined, fullMs: number | undefined;
    if (phase === "full-text") {
      const before = events.length,
        fullStart = performance.now(),
        store = new FullTextStore();
      for (const row of rows)
        await store.scan(row, { requestId: `bench-full-${scope}-${filter}` });
      fullMs = performance.now() - fullStart;
      const body = events.slice(before);
      const selectedPaths = new Set(rows.map((row) => row.info.path));
      fullBytes = body.reduce(
        (n, e) =>
          n +
          (e.kind === "readBlock" && selectedPaths.has(e.path)
            ? e.bytesRead
            : 0),
        0,
      );
      assert.ok(fullBytes > 0);
      if (filter === "active")
        assert.equal(
          body.filter(
            (e) =>
              e.kind === "readBlock" && e.path.includes("/sessions-archive/"),
          ).length,
          0,
        );
    }
    const after = process.memoryUsage();
    measurements.push({
      phase,
      side,
      scope,
      filter,
      firstBatchMs: first,
      completeMs: elapsed,
      heapDelta: after.heapUsed - memory.heapUsed,
      rssDelta: after.rss - memory.rss,
      maxRssKb: process.resourceUsage().maxRSS,
      rows: rows.length,
      scanEvents: scans.length,
      ...(fullBytes === undefined ? {} : { fullBytes, fullMs }),
    });
    return { rows, events };
  } finally {
    stop();
  }
}
try {
  if (only) {
    for (const scope of ["current", "all"] as const) {
      let complete: { root: string; cohort: Cohort } | undefined;
      for (const phase of ["first-batch", "complete"] as const) {
        const root = join(tmp, `${phase}-${only}-${scope}`),
          cohort = seedPhase(root, { sidecars: "all" });
        await run(only, scope, phase, root, cohort);
        if (phase === "complete") complete = { root, cohort };
      }
      await run(
        only,
        scope,
        "repeat",
        complete!.root,
        complete!.cohort,
        "all",
        true,
      );
      if (only === "fork") {
        for (const phase of ["archive-sidecar", "archive-migrate"] as const) {
          const root = join(tmp, `${phase}-${scope}`),
            cohort = seedPhase(root, {
              sidecars: phase === "archive-sidecar" ? "all" : "none",
              big: phase === "archive-sidecar",
            });
          await run("fork", scope, phase, root, cohort);
        }
        for (const filter of ["active", "all"] as const) {
          const root = join(tmp, `full-text-${scope}-${filter}`),
            cohort = seedPhase(root, { sidecars: "none" });
          await run("fork", scope, "full-text", root, cohort, filter);
        }
      }
    }
  } else
    for (const scope of ["current", "all"] as const) {
      let completeBase: { root: string; cohort: Cohort } | undefined,
        completeFork: { root: string; cohort: Cohort } | undefined;
      for (const phase of ["first-batch", "complete"] as const) {
        const baseRoot = join(tmp, `${phase}-baseline-${scope}`),
          forkRoot = join(tmp, `${phase}-fork-${scope}`),
          baseCohort = seedPhase(baseRoot, { sidecars: "all" }),
          forkCohort = seedPhase(forkRoot, { sidecars: "all" });
        const b = await run("baseline", scope, phase, baseRoot, baseCohort),
          f = await run("fork", scope, phase, forkRoot, forkCohort);
        assert.deepEqual(
          normalized(f.rows, forkRoot, "fork"),
          normalized(b.rows, baseRoot, "baseline"),
          `${phase}/${scope} parity`,
        );
        if (phase === "complete") {
          completeBase = { root: baseRoot, cohort: baseCohort };
          completeFork = { root: forkRoot, cohort: forkCohort };
        }
      }
      const b = await run(
          "baseline",
          scope,
          "repeat",
          completeBase!.root,
          completeBase!.cohort,
          "all",
          true,
        ),
        f = await run(
          "fork",
          scope,
          "repeat",
          completeFork!.root,
          completeFork!.cohort,
          "all",
          true,
        );
      assert.deepEqual(
        normalized(f.rows, completeFork!.root, "fork"),
        normalized(b.rows, completeBase!.root, "baseline"),
        `repeat/${scope} parity`,
      );
      const activeRoot = join(tmp, `active-fork-${scope}`),
        activeCohort = seedPhase(activeRoot, { sidecars: "all" }),
        active = await run(
          "fork",
          scope,
          "active-projection",
          activeRoot,
          activeCohort,
          "active",
        );
      const expected = normalized(
        b.rows.filter((r) => !r.archived),
        completeBase!.root,
        "baseline",
      );
      assert.deepEqual(
        normalized(active.rows, activeRoot, "fork"),
        expected,
        `active/${scope} parity`,
      );
      for (const phase of ["archive-sidecar", "archive-migrate"] as const) {
        const root = join(tmp, `${phase}-${scope}`),
          cohort = seedPhase(root, {
            sidecars: phase === "archive-sidecar" ? "all" : "none",
            big: phase === "archive-sidecar",
          });
        await run("fork", scope, phase, root, cohort);
      }
      for (const filter of ["active", "all"] as const) {
        const root = join(tmp, `full-text-${scope}-${filter}`),
          cohort = seedPhase(root, { sidecars: "none" });
        await run("fork", scope, "full-text", root, cohort, filter);
      }
    }
  console.log(
    JSON.stringify(
      {
        sdk: forkSdk,
        parityGate: only ? "n/a: single-side diagnostic" : "passed",
        baselinePremise:
          "fresh roots and unmodified SDK have no cross-call metadata cache",
        measurements,
      },
      null,
      2,
    ),
  );
} finally {
  if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgent;
  clearLiteCache();
  rmSync(tmp, { recursive: true, force: true });
}
