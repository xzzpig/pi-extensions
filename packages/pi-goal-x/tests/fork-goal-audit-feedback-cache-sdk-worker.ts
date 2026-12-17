import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { ModelRuntime, convertToLlm } from "@earendil-works/pi-coding-agent";
import { appendGoalEvents } from "../extensions/goal-ledger.ts";
import { AUDIT_FEEDBACK_REFERENCE } from "../extensions/fork-audit-scope.ts";
import { stabilizationHarness } from "./stabilization-utils.ts";

for (const api of ["openai-responses", "anthropic-messages"] as const) {
  test(`${api}: effective audit feedback preserves the candidate request prefix`, async () => {
    const h = stabilizationHarness();
    try {
      const runtime = await ModelRuntime.create({ authPath: path.join(h.cwd, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
      runtime.registerProvider("audit-cache-fixture", {
        baseUrl: "http://127.0.0.1:1", api, apiKey: "fixture-only",
        models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 128 }],
      });
      const model = runtime.getModel("audit-cache-fixture", "fixture")!;
      h.ctx.model = model;
      await h.start();
      const history = [{ role: "user", content: "A stable user history anchor", timestamp: 1 }];
      const tools = [...h.tools.values()].filter(tool => ["create_goal", "get_goal", "update_goal", "update_goal_task"].includes(tool.name));
      async function capture() {
        const { messages } = await h.event("context_with_system", { messages: history });
        let payload: any;
        await runtime.streamSimple(model, { systemPrompt: "Stable host policy", messages: convertToLlm(messages), tools }, {
          cacheRetention: "short", sessionId: "audit-cache-session", onPayload(value) {
            payload = h.event("before_provider_request", { payload: value }) ?? value;
            throw new Error("Captured before HTTP dispatch");
          },
        }).result();
        assert.ok(payload);
        return payload;
      }
      const baseline = await capture();
      const report = "[BLOCKER] Esc fails the agreed check.";
      assert.ok(appendGoalEvents({ cwd: h.cwd }, [{ type: "completion_requested", goalId: h.goal.id, at: "2026-01-01T00:00:00Z" }, { type: "audit_result", goalId: h.goal.id, auditId: "fixture-1", verdict: "disapproved", report, at: "2026-12-08T00:00:01Z" }]).ok);
      const rejected = await capture();
      assert.deepEqual(rejected.tools, baseline.tools);
      assert.deepEqual(rejected.system ?? rejected.instructions, baseline.system ?? baseline.instructions);
      assert.ok(JSON.stringify(rejected).includes(report));
      assert.ok(JSON.stringify(rejected).includes(AUDIT_FEEDBACK_REFERENCE));
      if (api === "openai-responses") {
        assert.deepEqual(rejected.input.slice(0, baseline.input.length), baseline.input);
      } else {
        const oldBlocks = baseline.messages[0].content;
        const nextBlocks = rejected.messages[0].content;
        assert.deepEqual(nextBlocks.slice(0, oldBlocks.length), oldBlocks);
        assert.equal(oldBlocks[0].text, history[0]!.content);
        assert.equal(oldBlocks[0].cache_control?.type, "ephemeral");
        assert.equal(nextBlocks.filter((block: any) => block.cache_control).length, 1);
      }
      assert.deepEqual(await capture(), rejected, "retries must not duplicate audit feedback");
      assert.ok(appendGoalEvents({ cwd: h.cwd }, [
        { type: "audit_started", goalId: h.goal.id, auditId: "fixture-2", at: "2026-12-08T00:00:02Z" },
        { type: "audit_result", goalId: h.goal.id, auditId: "fixture-2", verdict: "approved", report: "Verified", at: "2026-12-08T00:00:03Z" },
      ]).ok);
      const superseded = await capture();
      assert.match(JSON.stringify(superseded), /No current rejection.*historical reference/);
      assert.deepEqual(await capture(), superseded);
    } finally { await h.cleanup(); }
  });
}
