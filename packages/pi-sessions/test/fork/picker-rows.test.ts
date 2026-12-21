import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setReadProbe } from "../../src/fork/io-probe.ts";
import type { SessionRecord } from "../../src/types.ts";

const searchUrl = new URL("../../src/search.ts", import.meta.url).href;
const sessionsUrl = new URL("../../src/sessions.ts", import.meta.url).href;

function replaceOnce(
  source: string,
  needle: string,
  replacement: string,
  label: string,
): string {
  const first = source.indexOf(needle);
  if (first < 0 || source.indexOf(needle, first + needle.length) >= 0)
    throw new Error(`picker-rows test hook could not locate ${label}`);
  return `${source.slice(0, first)}${replacement}${source.slice(first + needle.length)}`;
}

// Count the upstream helpers at their real module boundaries without editing
// upstream sources.
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== searchUrl && url !== sessionsUrl) return result;
    if (result.source === undefined || result.source === null) return result;
    const source =
      typeof result.source === "string"
        ? result.source
        : Buffer.from(result.source as ArrayBuffer).toString("utf8");
    let transformed =
      'import{noteRead as __pickerRowsNoteRead}from"./fork/io-probe.ts";' +
      source;
    if (url === searchUrl) {
      transformed = replaceOnce(
        transformed,
        "function matchScore(info,query){",
        'function matchScore(info,query){__pickerRowsNoteRead({kind:"pickerScore",path:info.path});',
        "matchScore",
      );
      transformed = replaceOnce(
        transformed,
        "function sortRecords(records,query,sort){",
        'function sortRecords(records,query,sort){__pickerRowsNoteRead({kind:"pickerSortInput",path:records[0]?.info?.path??"",count:records.length});',
        "sortRecords",
      );
    } else {
      transformed = replaceOnce(
        transformed,
        "function buildRows(records,options){",
        'function buildRows(records,options){__pickerRowsNoteRead({kind:"pickerBuildRows",path:records[0]?.info?.path??"",count:records.length});',
        "buildRows",
      );
    }
    return { ...result, format: "module", source: transformed, shortCircuit: true };
  },
});

const rec = (
  path: string,
  options: {
    modified?: string;
    name?: string;
    parentSessionPath?: string;
    relation?: SessionRecord["relation"];
    archived?: boolean;
    body?: string;
  } = {},
): SessionRecord => {
  const modified = new Date(options.modified ?? "2026-01-01T00:00:00Z");
  const text = options.body ?? path;
  return {
    info: {
      path,
      id: path,
      cwd: "/work",
      name: options.name,
      parentSessionPath: options.parentSessionPath,
      created: modified,
      modified,
      messageCount: 1,
      firstMessage: text,
      allMessagesText: text,
    },
    titleText: text,
    archived: options.archived ?? false,
    archiveDate: modified,
    relation: options.relation,
  };
};

function recordCounts() {
  const counts = { buildRows: 0, buildInput: 0, score: 0, sortInput: 0, sortRows: 0 };
  const stop = setReadProbe((event) => {
    if (event.kind === "pickerBuildRows") {
      counts.buildRows++;
      counts.buildInput += event.count;
    } else if (event.kind === "pickerSortInput") {
      counts.sortInput++;
      counts.sortRows += event.count;
    } else if (event.kind === "pickerScore") counts.score++;
  });
  return {
    counts,
    reset() {
      counts.buildRows = 0;
      counts.buildInput = 0;
      counts.score = 0;
      counts.sortInput = 0;
      counts.sortRows = 0;
    },
    stop,
  };
}

test("picker row cache serves cursor moves, redraws and path display without rebuilding or scoring", async () => {
  const { PickerState } = await import("../../src/picker-state.ts");
  const records = Array.from({ length: 14 }, (_, index) =>
    rec(`/w/${String(index).padStart(2, "0")}.jsonl`, {
      name: `item-${index}`,
      body: `item body ${index}`,
      modified: `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00Z`,
    }),
  );
  const state = new PickerState(records, undefined, "/work");
  const counter = recordCounts();
  try {
    state.setQuery("item");
    const first = state.rows();
    assert.equal(first.length, 14);
    assert.equal(counter.counts.buildRows, 1);
    assert.equal(counter.counts.score, 14);
    assert.equal(counter.counts.sortInput, 1);
    assert.equal(counter.counts.sortRows, 14);
    counter.reset();

    for (let index = 0; index < 6; index++) state.move(1);
    for (let index = 0; index < 6; index++) state.move(-1);
    state.togglePath();
    for (let index = 0; index < 5; index++) {
      assert.equal(state.rows(), first);
      assert.ok(state.selectedRow());
    }
    assert.deepEqual(counter.counts, {
      buildRows: 0,
      buildInput: 0,
      score: 0,
      sortInput: 0,
      sortRows: 0,
    });
    assert.equal(state.showPath, true);
    assert.equal(state.selectedRow()?.record.info.path, records[13]!.info.path);
  } finally {
    counter.stop();
  }
});

test("picker row cache invalidates for view changes, overrides, records and body projection", async () => {
  const { PickerState } = await import("../../src/picker-state.ts");
  const { buildRows, descendantCounts, filterRecords } = await import(
    "../../src/sessions.ts"
  );
  const { parseQuery } = await import("../../src/search.ts");
  const root = rec("/w/root.jsonl", {
    name: "root",
    modified: "2026-01-05T00:00:00Z",
    body: "root body needle",
  });
  const child = rec("/w/child.jsonl", {
    name: "kid",
    modified: "2026-01-03T00:00:00Z",
    parentSessionPath: root.info.path,
    relation: "fork",
    body: "kid body",
  });
  const sub = rec("/w/sub.jsonl", {
    name: "sub",
    modified: "2026-01-02T00:00:00Z",
    parentSessionPath: root.info.path,
    relation: "subagent",
    body: "sub body",
  });
  const archived = rec("/w/archive.jsonl", {
    name: "old",
    modified: "2026-01-01T00:00:00Z",
    archived: true,
    body: "archived body",
  });
  const state = new PickerState([root, child, sub, archived], root.info.path, "/work");
  const counter = recordCounts();
  const reference = (overrides: ReadonlyMap<string, boolean> = new Map()) => {
    const query = parseQuery(state.query);
    const visible =
      state.expansionMode === "all"
        ? [root, child, sub, archived]
        : [root, child, sub, archived].filter((record) => record.relation !== "subagent");
    const expand = new Set<string>();
    if (state.expansionMode === "all" || state.expansionMode === "children") {
      for (const record of state.expansionMode === "all" ? [root, child, sub, archived] : visible)
        if (record.info.path === root.info.path) expand.add(record.info.path);
    }
    for (const [path, value] of overrides) {
      if (value) expand.add(path);
      else expand.delete(path);
    }
    return buildRows(
      filterRecords(visible, {
        archiveFilter: state.archiveFilter,
        namedOnly: state.namedOnly,
      }),
      {
        query,
        sort: state.sort,
        expand,
        descendantCounts: descendantCounts([root, child, sub, archived]),
      },
    ).map((row) => row.record.info.path);
  };
  try {
    // Initial view and cache hit.
    const initial = state.rows();
    assert.deepEqual(initial.map((row) => row.record.info.path), reference());
    assert.equal(state.selectedRow()?.record.info.path, root.info.path);
    counter.reset();
    assert.equal(state.rows(), initial);
    assert.equal(counter.counts.buildRows, 0);
    assert.equal(counter.counts.score, 0);

    // Query input: one rebuild, one score pass over the visible records, and a
    // flat result list matching the original search ordering.
    state.setQuery("needle");
    const expectedQuery = reference();
    counter.reset();
    const queryRows = state.rows();
    assert.deepEqual(queryRows.map((row) => row.record.info.path), expectedQuery);
    assert.deepEqual(queryRows.map((row) => row.record.info.path), [root.info.path]);
    assert.ok(queryRows.every((row) => row.depth === 0));
    assert.equal(counter.counts.buildRows, 1);
    assert.equal(counter.counts.score, 2); // root + child visible (no subagent)
    counter.reset();

    // Invalid regular expressions and empty queries preserve existing results.
    state.setQuery("re:([");
    assert.deepEqual(state.rows(), []);
    assert.equal(counter.counts.buildRows, 1);
    counter.reset();
    state.setQuery("");
    const expectedEmpty = reference();
    counter.reset();
    assert.deepEqual(state.rows().map((row) => row.record.info.path), expectedEmpty);
    assert.deepEqual(counter.counts, {
      buildRows: 1,
      buildInput: 2,
      score: 0,
      sortInput: 1,
      sortRows: 2,
    });
    counter.reset();

    // Expansion preset and per-row overrides invalidate the structure.
    state.stepExpansion(1);
    const expectedChildren = reference();
    counter.reset();
    const children = state.rows();
    assert.deepEqual(children.map((row) => row.record.info.path), expectedChildren);
    assert.deepEqual(children.map((row) => row.record.info.path), [
      root.info.path,
      child.info.path,
    ]);
    state.toggleExpand();
    const expectedCollapsed = reference(new Map([[root.info.path, false]]));
    counter.reset();
    assert.deepEqual(state.rows().map((row) => row.record.info.path), expectedCollapsed);
    assert.equal(counter.counts.buildRows, 1);
    counter.reset();

    // Sort, archive filter, named-only, scope and path-display controls.
    state.stepExpansion(1); // all
    state.rows();
    counter.reset();
    const expectViewChange = (change: () => void, expected: string[]) => {
      change();
      const paths = reference();
      counter.reset();
      assert.deepEqual(
        state.rows().map((row) => row.record.info.path),
        paths,
      );
      assert.deepEqual(paths, expected);
      assert.equal(counter.counts.buildRows, 1);
    };
    expectViewChange(() => state.cycleSort(), [
      "/w/root.jsonl",
      "/w/child.jsonl",
      "/w/sub.jsonl",
    ]);
    expectViewChange(() => state.cycleArchiveFilter(), [
      "/w/archive.jsonl",
    ]);
    expectViewChange(() => state.setArchiveFilter("all"), [
      "/w/root.jsonl",
      "/w/child.jsonl",
      "/w/sub.jsonl",
      "/w/archive.jsonl",
    ]);
    expectViewChange(() => state.toggleNamed(), [
      "/w/root.jsonl",
      "/w/child.jsonl",
      "/w/sub.jsonl",
      "/w/archive.jsonl",
    ]);
    counter.reset();
    const beforePath = state.rows();
    state.togglePath();
    assert.equal(state.rows(), beforePath);
    assert.equal(counter.counts.buildRows, 0);
    // scope is part of the cache key even though rows derive from records.
    state.cycleScope();
    counter.reset();
    assert.equal(state.rows().length, 4);
    assert.equal(counter.counts.buildRows, 1);
    counter.reset();

    // Record replacement invalidates and keeps selection by path.
    const renamed = rec("/w/root.jsonl", {
      name: "root-renamed",
      modified: "2026-01-05T00:00:00Z",
      body: "root body needle",
    });
    const selectedBefore = state.selectedRow()?.record.info.path;
    state.setRecords([renamed, child, sub, archived]);
    const replaced = state.rows();
    assert.equal(
      replaced.find((row) => row.record.info.path === "/w/root.jsonl")?.record
        .info.name,
      "root-renamed",
    );
    assert.equal(state.selectedRow()?.record.info.path, selectedBefore);
    assert.equal(counter.counts.buildRows, 1);
    counter.reset();

    // Body release/replacement changes Full query matches immediately.
    const stateBody = new PickerState(
      [rec("/w/body.jsonl", { name: "body", body: "plain" })],
      undefined,
      "/work",
    );
    stateBody.toggleFullText();
    stateBody.setQuery("hidden-body");
    assert.deepEqual(stateBody.rows(), []);
    counter.reset();
    const withBody = rec("/w/body.jsonl", {
      name: "body",
      body: "hidden-body text",
    });
    stateBody.setRecords([withBody]);
    assert.equal(stateBody.rows().length, 1);
    assert.equal(counter.counts.buildRows, 1);
    assert.equal(counter.counts.score, 1);
    counter.reset();
    // Releasing the projection clears the cached body match on the next view.
    stateBody.setRecords([rec("/w/body.jsonl", { name: "body", body: "plain" })]);
    assert.deepEqual(stateBody.rows(), []);
    assert.equal(counter.counts.buildRows, 1);
    assert.equal(counter.counts.score, 1);
  } finally {
    counter.stop();
  }
});

test("loading start and finish invalidate while loading progress keeps the current selection path", async () => {
  const { PickerState } = await import("../../src/picker-state.ts");
  const one = rec("/w/a.jsonl", { name: "a", modified: "2026-01-02T00:00:00Z" });
  const two = rec("/w/b.jsonl", { name: "b", modified: "2026-01-01T00:00:00Z" });
  const state = new PickerState([one, two], one.info.path, "/work");
  const counter = recordCounts();
  try {
    assert.equal(state.selectedRow()?.record.info.path, one.info.path);
    state.beginLoading();
    assert.equal(counter.counts.buildRows, 1);
    assert.deepEqual(state.rows(), []);
    const afterStart = counter.counts.buildRows;
    state.setLoadingProgress(0, 2, "live");
    state.rows();
    assert.equal(counter.counts.buildRows, afterStart);
    state.setRecords([one]);
    state.rows();
    assert.equal(counter.counts.buildRows, afterStart + 1);
    state.setRecords([one, two]);
    state.finishLoading([one, two]);
    assert.equal(state.loading, false);
    assert.equal(state.selectedRow()?.record.info.path, one.info.path);
    assert.equal(counter.counts.buildRows, afterStart + 2);
  } finally {
    counter.stop();
  }
});
