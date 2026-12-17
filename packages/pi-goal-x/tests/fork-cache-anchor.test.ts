import assert from "node:assert/strict";
import test from "node:test";
import { cacheGoalHistory } from "../extensions/goal-prompt-cache.ts";

for (const scenario of ["stable", "full", "mixed TTL", "thinking"]) {
  test(`history prefix breakpoint: ${scenario}`, () => {
    const control = { type: "ephemeral", ttl: "1h" };
    const anchor = { type: scenario === "thinking" ? "thinking" : "text", text: "stable" };
    const latest = { type: "text", text: "changed by host" };
    const tail = { type: "text", text: "live", cache_control: control };
    const payload = {
      tools: [{ cache_control: scenario === "mixed TTL" ? { type: "ephemeral" } : control }],
      system: Array.from({ length: scenario === "full" ? 2 : 1 }, () => ({ cache_control: control })),
      messages: [{ role: "assistant", content: [anchor] }, { role: "user", content: [latest, tail] }],
    };
    assert.equal(cacheGoalHistory(payload, "live"), payload);
    assert.deepEqual(Reflect.get(anchor, "cache_control"), scenario === "stable" ? control : undefined);
    assert.deepEqual(Reflect.get(latest, "cache_control"), control);
    assert.equal(tail.cache_control, undefined);
  });
}
