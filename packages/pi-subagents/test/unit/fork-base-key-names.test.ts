import assert from "node:assert/strict";
import test from "node:test";
import { Key } from "@earendil-works/pi-tui";
import { BASE_KEY_NAMES } from "../../src/extension/fork-base-key-names.ts";

test("host-free shortcut validation accepts the same base keys as pi-tui", () => {
	const names = Object.values(Key).flatMap((value) => typeof value === "string" ? [value.toLowerCase()] : []);
	assert.deepEqual(new Set(BASE_KEY_NAMES), new Set(names));
});
