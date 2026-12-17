import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { parseForkConfig } from "../../fork/defaults.ts";
import tidy from "../../src/index.ts";
import { TIDY_SETTINGS } from "../../src/settings-popup.ts";
import { reportsHidden } from "../../src/tools/launched-work.ts";
import { forkFramesEnabled } from "../../src/tools/tool-frame.ts";
import { harness, loadTidy } from "../renderer-harness.ts";

initTheme("dark");

test("popup edits the three ownership flags without changing other fork defaults", () => {
  for (const key of ["frameTools", "writePreview", "nativeThinking"] as const) {
    const row = TIDY_SETTINGS.find(item => item.id === key)!;
    const initial = parseForkConfig({});
    const patch = {};
    row.writePatch(patch, !row.readInitial({}, initial));
    assert.deepEqual(parseForkConfig(patch), { ...initial, [key]: !initial[key] });
  }
});

test("reloading without tool frames restores original reports, even after opting in", () => {
  for (const frameTools of [true, false, true]) {
    loadTidy(tidy, harness().pi, { frameTools, hideJobNotifications: true, backgroundJobs: false });
    assert.equal(reportsHidden(), frameTools);
    assert.equal(forkFramesEnabled.get(), frameTools);
  }
});
