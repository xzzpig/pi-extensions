import assert from "node:assert/strict";
import test from "node:test";
import goalShell from "../extensions/goal-shell.ts";
import { getGoalWorkflowControl } from "../extensions/goal-workflow-control.ts";
import { createFakeHost } from "./support/extension-harness.ts";
import { removeDir, tempDir } from "./support/fs.ts";

test("first create_goal after light tree navigation replaces idle workflow control for this session only", async () => {
  const cwd = tempDir("goal-light-tree-");
  const sessionId = "tree-session";
  const h = createFakeHost({ cwd, sessionId, mode: "print", hasUI: false });
  try {
    await goalShell(h.pi as never);
    await h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
    const initial = getGoalWorkflowControl(sessionId);
    assert.equal(initial?.getFocus?.(), null);
    await h.handlers.get("session_tree")!({ type: "session_tree" }, h.ctx);
    assert.equal(initial?.getFocus?.(), undefined);
    const idle = getGoalWorkflowControl(sessionId);
    assert.equal(idle?.getFocus?.(), null);
    const objective = "Implement the reviewed change";
    await h.tools
      .get("create_goal")!
      .execute("create", { objective }, undefined, undefined, h.ctx);
    const live = getGoalWorkflowControl(sessionId);
    const snapshot = live?.getSnapshot();
    assert.ok(live && snapshot);
    assert.equal(snapshot.identity.sessionId, sessionId);
    assert.equal(snapshot.objective, objective);
    assert.equal(idle?.getFocus?.(), undefined);
    const wrong = { ...snapshot.identity, sessionId: "another-session" };
    assert.equal(
      (
        await live.request({
          kind: "pause",
          identity: wrong,
          reason: "wrong owner",
        })
      ).ok,
      false,
    );
    assert.deepEqual(live.getIdentity(), snapshot.identity);
    await h.handlers.get("session_shutdown")!({}, h.ctx);
    assert.equal(getGoalWorkflowControl(sessionId), undefined);
    assert.equal(live.getIdentity(), undefined);
  } finally {
    removeDir(cwd);
  }
});
