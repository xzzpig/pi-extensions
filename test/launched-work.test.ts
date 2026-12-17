/** The record of work a call launched: what each source's reader takes in, and the store's rules. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  claimWork, connectWork, noteRenderedResult, noteReport, rebuildWork, registerWork, resetWork, setWorkOptions, takeReport, tickFor,
  workFor, workIn, workStamp, type EventBusLike, type LaunchedWork,
} from "../src/tools/launched-work.ts";

const NOTIFICATION = "ad-process:notification";
const DELEGATE = "billion-context:delegate-notification";

/** pi's extension bus, with pi-processes answering for the jobs it knows. */
function bus(known: Record<string, object> = {}) {
  const listeners = new Map<string, Array<(data: unknown) => void>>();
  const events: EventBusLike = {
    emit(channel, data) {
      if (channel === "processes:request:get") {
        const { id, reply } = data as { id: string; reply(info: unknown): void };
        reply(known[id] ?? null);
      }
      for (const handler of listeners.get(channel) ?? []) handler(data);
    },
    on(channel, handler) {
      listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
      return () => listeners.set(channel, (listeners.get(channel) ?? []).filter((each) => each !== handler));
    },
  };
  return events;
}

/** pi's side of `registerWork`: handlers by event, and the patch a `tool_result` handler returns. */
function host() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const pi = { on: (name: string, handler: (event: any, ctx: any) => any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]) };
  registerWork(pi as any);
  return (name: string, event: any = {}, branch: unknown[] = []) => {
    const ctx = { sessionManager: { getBranch: () => branch } };
    for (const handler of handlers.get(name) ?? []) {
      const patch = handler(event, ctx);
      if (patch) Object.assign(event, patch);
    }
    return event;
  };
}

const info = (id: string, extra: object = {}) => ({ id, name: id, command: `run ${id}`, cwd: "/w", status: "running", startTime: 1_000, ...extra });

const processStart = (callId: string, id: string, extra: object = {}) => ({
  toolCallId: callId, toolName: "process", args: { action: "start" }, isPartial: false,
  result: { isError: false, details: { action: "start", process: info(id) } }, ...extra,
});

const notification = (processId: string, kind: string, at: number, extra: object = {}) => ({
  role: "custom", customType: NOTIFICATION, content: `[process] "${processId}" ${kind}`, timestamp: at,
  details: { processId, kind, timestamp: at, ...extra },
});

const extensionStart = (callId: string, jobs: unknown) => ({
  toolCallId: callId, toolName: "bash", args: { command: "make" }, isPartial: false,
  result: { isError: false, details: { backgroundJobs: jobs } },
});

const extensionReport = (callId: string, id: string, at: number, report: object, content: unknown = `job ${id} ended`) => ({
  role: "custom", customType: "background-job", content, timestamp: at, details: { backgroundJob: { toolCallId: callId, id, ...report } },
});

const delegate = (at: number, runs: unknown[]) => ({ role: "custom", customType: DELEGATE, content: "Sub-agent finished.", timestamp: at, details: { version: 1, runs } });

const shape = (work: readonly LaunchedWork[]) => work.map((each) => [each.name, each.status, each.said ?? null]);

test("pi-processes: only a successful `process start` result starts a job", () => {
  resetWork();
  noteRenderedResult(processStart("a", "p1", { result: { isError: true, details: { process: info("p1") } } }));
  noteRenderedResult(processStart("b", "p2", { isPartial: true }));
  noteRenderedResult(processStart("c", "p3", { args: { action: "list" } }));
  noteRenderedResult(processStart("d", "p4", { result: { isError: false, details: {} } }));
  for (const call of ["a", "b", "c", "d"]) assert.deepEqual(workFor(call), [], call);
  noteRenderedResult(processStart("e", "p5"));
  assert.deepEqual(shape(workFor("e")), [["p5", "running", null]]);
  assert.equal(workFor("e")[0]!.command, "run p5");
});

test("pi-processes: how a process ended reads as done, failed or stopped", () => {
  resetWork();
  const ending = (id: string, extra: object) => {
    connectWork(bus({ [id]: info(id, extra) }));
    noteRenderedResult(processStart(`call-${id}`, id));
    return workFor(`call-${id}`)[0]!;
  };
  const ok = ending("ok", { status: "exited", success: true, exitCode: 0, endTime: 5_000 });
  assert.deepEqual([ok.status, ok.exitCode, ok.endTime], ["done", 0, 5_000]);
  const bad = ending("bad", { status: "exited", success: false, exitCode: 2, endReason: "exit" });
  assert.deepEqual([bad.status, bad.exitCode, bad.note], ["failed", 2, undefined]);
  const killed = ending("killed", { status: "killed", signal: { name: "SIGTERM" } });
  assert.deepEqual([killed.status, killed.said, killed.signal], ["stopped", "killed", "SIGTERM"]);
  const stopping = ending("stopping", { status: "terminating" });
  assert.equal(stopping.status, "running");
  connectWork(undefined);
});

test("pi-processes 0.14: the drawn report under the new name is read; its undrawn copy under the old name is not", () => {
  resetWork();
  noteRenderedResult(processStart("a", "p1"));
  const drawn = { ...notification("p1", "failure", 2_000, { exitCode: 2 }), customType: "pi-processes:notification", display: true };
  const copy = { ...notification("p1", "failure", 2_000, { exitCode: 2 }), display: false };
  noteReport(copy);
  assert.equal(workFor("a")[0]!.status, "running", "the copy says nothing");
  noteReport(drawn);
  assert.deepEqual([workFor("a")[0]!.status, workFor("a")[0]!.exitCode, workFor("a")[0]!.reports.length], ["failed", 2, 1]);
  claimWork("a");
  assert.equal(takeReport(drawn), true);
  // A session from before 0.14 has the old name only, drawn.
  rebuildWork([
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "b", name: "process", arguments: { action: "start" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "b", toolName: "process", details: { process: info("p2") } } },
    { type: "custom_message", ...notification("p2", "success", 3_000, { exitCode: 0 }), display: true },
  ]);
  assert.deepEqual([workFor("b")[0]!.status, workFor("b")[0]!.exitCode], ["done", 0]);
});

test("pi-processes: a job its manager does not know is gone, and only a running one", () => {
  resetWork();
  connectWork(bus({}));
  noteRenderedResult(processStart("a", "lost"));
  assert.equal(workFor("a")[0]!.status, "gone");
  // Saved as failed, rebuilt after the manager restarted: still failed.
  rebuildWork([
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "a", arguments: { action: "start" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "a", toolName: "process", details: { process: info("p1") } } },
    { type: "custom_message", ...notification("p1", "failure", 2_000, { exitCode: 1 }) },
  ]);
  assert.deepEqual([workFor("a")[0]!.status, workFor("a")[0]!.exitCode], ["failed", 1]);
  connectWork(undefined);
});

test("pi-processes: live events update the job and ask for a frame", () => {
  resetWork();
  const events = bus({ p1: info("p1") });
  connectWork(events);
  let frames = 0;
  noteRenderedResult({ ...processStart("a", "p1"), ui: { requestRender: () => frames++ } });
  events.emit("processes:ended", info("p1", { status: "exited", success: true, exitCode: 0, endTime: 4_000 }));
  assert.equal(workFor("a")[0]!.status, "done");
  assert.equal(frames, 1);
  // The same ending again changes nothing, and asks for nothing.
  events.emit("processes:ended", info("p1", { status: "exited", success: true, exitCode: 0, endTime: 4_000 }));
  assert.equal(frames, 1);
  connectWork(undefined);
});

test("pi-processes: an ended job stays ended, its exit details with it", () => {
  resetWork();
  noteRenderedResult(processStart("a", "p1"));
  noteReport(notification("p1", "success", 2_000, { exitCode: 0 }));
  noteReport(notification("p1", "failure", 3_000, { exitCode: 1 }));
  const [job] = workFor("a");
  assert.deepEqual([job!.status, job!.exitCode, job!.endTime], ["done", 0, 2_000]);
});

test("pi-processes: matched lines are plain, kept once, and stop at ten", () => {
  resetWork();
  const events = bus({ p1: info("p1") });
  connectWork(events);
  noteRenderedResult(processStart("a", "p1"));
  const match = (at: number, line: string) => ({ kind: "log_match", processId: "p1", timestamp: at, logMatch: { pattern: "tick", stream: "stdout", line } });
  // The live event and the message that persists it are the same line.
  events.emit("processes:notification", match(10, "\x1b[31mtick\x1b[0m 1\r\n\x1b]0;title\x07"));
  noteReport({ ...notification("p1", "log_match", 10), details: match(10, "\x1b[31mtick\x1b[0m 1\r\n\x1b]0;title\x07") });
  assert.deepEqual(workFor("a")[0]!.lines?.map((line) => line.text), ["matched stdout: tick 1"]);
  assert.equal(workFor("a")[0]!.note, "tick matched");
  for (let i = 2; i <= 14; i++) events.emit("processes:notification", match(i * 10, `tick ${i}`));
  const lines = workFor("a")[0]!.lines!;
  assert.equal(lines.length, 10);
  assert.equal(lines[0]!.text, "matched stdout: tick 5");
  connectWork(undefined);
});

test("another extension: a start declares its jobs, a report ends one", () => {
  resetWork();
  noteRenderedResult(extensionStart("a", [{ id: "bg1", name: "build", startTime: 1_000, command: "make", cwd: "/w" }, { id: "bg2", startTime: 1_000 }]));
  assert.deepEqual(shape(workFor("a")), [["build", "running", null], ["bg2", "running", null]]);
  noteReport(extensionReport("a", "bg1", 5_000, { status: "failed", exitCode: 3, endTime: 4_000 }));
  noteReport(extensionReport("a", "bg2", 5_000, { status: "killed", signal: "SIGKILL\x1b[2J" }));
  const [build, other] = workFor("a");
  assert.deepEqual([build!.status, build!.exitCode, build!.endTime], ["failed", 3, 4_000]);
  assert.deepEqual([other!.status, other!.said, other!.signal], ["stopped", "killed", "SIGKILL"]);
});

test("another extension: malformed starts and reports are ignored, and one id on two calls is two jobs", () => {
  resetWork();
  noteRenderedResult(extensionStart("a", [{ id: "x" }, { startTime: 1 }, "bg", null]));
  assert.deepEqual(workFor("a"), [], "no start time, no id: nothing to time a row by");
  noteReport(extensionReport("a", "bg1", 1, { status: "exploded" }));
  noteReport({ role: "custom", customType: "background-job", content: "x", timestamp: 1, details: { backgroundJob: { id: "bg1", status: "done" } } });
  assert.deepEqual(workFor("a"), []);
  noteRenderedResult(extensionStart("b", [{ id: "bg1", startTime: 1 }]));
  noteRenderedResult(extensionStart("c", [{ id: "bg1", startTime: 1 }]));
  noteReport(extensionReport("b", "bg1", 2, { status: "done" }));
  assert.deepEqual([workFor("b")[0]!.status, workFor("c")[0]!.status], ["done", "running"]);
});

test("another extension: a report ahead of its start, or on a job its call never declared, lands on that call", () => {
  resetWork();
  noteReport(extensionReport("a", "quick", 2_000, { status: "done", exitCode: 0 }));
  assert.deepEqual(shape(workFor("a")), [["quick", "done", null]], "the report names the call");
  noteRenderedResult(extensionStart("a", [{ id: "quick", name: "build quick", startTime: 1_000 }]));
  const [job] = workFor("a");
  assert.deepEqual([job!.name, job!.startTime, job!.status], ["build quick", 1_000, "done"], "the start fills in, the ending stays");
});

test("billion-context: each run a notice names is a sub-agent on the call that launched it", () => {
  resetWork();
  noteReport(delegate(1_000, [
    { runId: "r1", agent: "reviewer", status: "completed", originToolCallId: "a" },
    { runId: "r2", status: "failed", originToolCallId: "a" },
    { runId: "r3", status: "cancelled", originToolCallId: "a" },
  ]));
  assert.deepEqual(shape(workFor("a")), [["reviewer", "done", "completed"], ["r2", "failed", "failed"], ["r3", "stopped", "cancelled"]]);
  assert.ok(workFor("a").every((work) => work.kind === "sub-agent"));
  // One run it cannot read, and the whole notice says nothing.
  noteReport(delegate(2_000, [{ runId: "r4", status: "completed", originToolCallId: "b" }, { status: "completed" }]));
  assert.deepEqual(workFor("b"), []);
});

test("billion-context: a run's newest notice says where it stands, whatever order they are read in", () => {
  resetWork();
  noteReport(delegate(1_000, [{ runId: "r1", status: "needs a decision", originToolCallId: "a" }]));
  assert.deepEqual(shape(workFor("a")), [["r1", "stopped", "needs a decision"]]);
  noteReport(delegate(3_000, [{ runId: "r1", status: "completed", originToolCallId: "a" }]));
  assert.deepEqual(shape(workFor("a")), [["r1", "done", "completed"]]);
  noteReport(delegate(2_000, [{ runId: "r1", status: "running", originToolCallId: "a" }]));
  assert.deepEqual(shape(workFor("a")), [["r1", "done", "completed"]], "an older notice read late");
  assert.equal(workFor("a")[0]!.reports.length, 3);
});

test("backgroundJobs off: jobs hang nowhere and claim nothing; sub-agents still do", () => {
  resetWork({ jobs: false, hide: true });
  noteRenderedResult(processStart("a", "p1"));
  noteReport(delegate(1, [{ runId: "r1", status: "completed", originToolCallId: "a" }]));
  assert.deepEqual(workFor("a").map((work) => work.kind), ["sub-agent"]);
  setWorkOptions({ jobs: true, hide: true });
  assert.deepEqual(workFor("a").map((work) => work.kind), ["job", "sub-agent"]);
});

test("a report draws nothing only in the frame its call claimed every record it names", () => {
  resetWork();
  noteRenderedResult(processStart("a", "p1"));
  noteRenderedResult(processStart("b", "p2"));
  const ended = notification("p1", "success", 2_000);
  takeReport(ended); // first sight
  assert.equal(takeReport(ended), false, "its call has not drawn");
  claimWork("a");
  assert.equal(takeReport(ended), true);
  assert.equal(takeReport(ended), false, "one claim answers one render");
  // A notice on two runs, one of them on a call that is not drawn.
  const both = delegate(3_000, [{ runId: "r1", status: "completed", originToolCallId: "a" }, { runId: "r2", status: "completed", originToolCallId: "gone" }]);
  claimWork("a");
  assert.equal(takeReport(both), false);
  // A block with a picture keeps its place: the row cannot give it back.
  const pictured = { ...notification("p2", "success", 4_000), content: [{ type: "text", text: "done" }, { type: "image", data: "", mimeType: "image/png" }] };
  claimWork("b");
  assert.equal(takeReport(pictured), false);
  assert.equal(workFor("b")[0]!.status, "done", "its row still takes the state");
  // `hideJobNotifications: false`: rows, and the block too.
  setWorkOptions({ jobs: true, hide: false });
  claimWork("a");
  assert.equal(takeReport(ended), false);
});

test("a report first read in its own render is hidden that frame when its record is already claimed", () => {
  resetWork();
  noteRenderedResult(processStart("a", "p1"));
  claimWork("a");
  const first = notification("p1", "log_match", 2_000, { logMatch: { pattern: "READY", stream: "stdout", line: "READY" } });
  const second = notification("p1", "log_match", 3_000, { logMatch: { pattern: "READY", stream: "stdout", line: "READY again" } });
  assert.equal(takeReport(first), true, "no frame with the block in it");
  assert.equal(takeReport(second), true, "each message takes the same claim once");
  assert.equal(takeReport(first), false, "and only once");
  claimWork("a");
  assert.deepEqual([takeReport(first), takeReport(second)], [true, true]);
});

test("a report is read once per message: redrawing it asks for no frame", () => {
  resetWork();
  let frames = 0;
  noteRenderedResult({ ...processStart("a", "p1"), ui: { requestRender: () => frames++ } });
  const first = extensionReport("x", "bg1", 1, { status: "done" });
  const second = extensionReport("x", "bg1", 2, { status: "failed" });
  for (let i = 0; i < 3; i++) {
    takeReport(first);
    takeReport(second);
  }
  assert.equal(frames, 2, "one frame each, the first time it is seen");
  // The same message rebuilt from the session file is the same report.
  noteReport({ ...first });
  assert.equal(workFor("x")[0]!.reports.length, 2);
});

test("work started inside a program hangs on the program's call, and is saved on its result", () => {
  resetWork();
  connectWork(bus({ p1: info("p1") }));
  const emit = host();
  emit("tool_execution_start", { toolCallId: "outer/1", parentToolCallId: "outer", toolName: "process" });
  emit("tool_result", { toolCallId: "outer/1", parentToolCallId: "outer", toolName: "process", input: { action: "start" }, details: { process: info("p1") }, isError: false });
  emit("tool_result", { toolCallId: "outer/2", parentToolCallId: "outer", toolName: "bash", input: {}, details: { backgroundJobs: [{ id: "bg1", startTime: 1 }] }, isError: false });
  assert.deepEqual(workFor("outer").map((work) => work.name), ["p1", "bg1"], "drawn before the program ends");
  const saved = emit("tool_result", { toolCallId: "outer", toolName: "codemode", input: {}, details: { calls: [] }, isError: false }).details;
  assert.deepEqual(saved.calls, [], "the tool's own details stay");
  assert.deepEqual(saved.tidyBackgroundJobs.map((job: any) => [job.id, job.status, job.toolCallId ?? null]), [["p1", "running", null], ["bg1", "running", "outer/2"]]);
  // Details that are not an object are not ours to replace.
  emit("tool_execution_start", { toolCallId: "other/1", parentToolCallId: "other", toolName: "process" });
  emit("tool_result", { toolCallId: "other/1", parentToolCallId: "other", toolName: "process", input: { action: "start" }, details: { process: info("p2") }, isError: false });
  assert.equal(emit("tool_result", { toolCallId: "other", toolName: "codemode", input: {}, details: "text", isError: false }).details, "text");
  connectWork(undefined);

  // A resumed session: pi kept the program's result, not the calls inside it.
  const branch = [
    { type: "message", message: { role: "toolResult", toolCallId: "outer", toolName: "codemode", details: saved } },
    { type: "custom_message", ...extensionReport("outer/2", "bg1", 9, { status: "failed", exitCode: 3 }) },
    { type: "message", message: { role: "toolResult", toolCallId: "bad", toolName: "codemode", details: { tidyBackgroundJobs: [{ id: "p9" }, { name: "x", status: "running" }, 7] } } },
  ];
  connectWork(bus({ p1: info("p1", { status: "exited", success: true, exitCode: 0 }) }));
  emit("session_start", {}, branch);
  assert.deepEqual(workFor("outer").map((work) => [work.name, work.status, work.exitCode]), [["p1", "done", 0], ["bg1", "failed", 3]]);
  assert.deepEqual(workFor("bad"), []);
  connectWork(undefined);
});

test("a run launched inside a program is claimed by the program's call once its result names the call", () => {
  resetWork();
  const notice = delegate(5, [{ runId: "r1", status: "completed", originToolCallId: "outer/1" }]);
  takeReport(notice);
  claimWork("outer");
  assert.equal(takeReport(notice), false, "nothing says outer/1 is inside outer yet");
  noteRenderedResult({ toolCallId: "outer", toolName: "codemode", isPartial: false, result: { details: { calls: [{ id: "outer/1", name: "acp_delegate" }] } } });
  claimWork("outer");
  assert.equal(takeReport(notice), true);
});

test("a branch rebuilds from its own entries: results paired with their calls' arguments, reports replayed", () => {
  resetWork();
  noteRenderedResult(processStart("old", "p0"));
  rebuildWork([
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "process", arguments: { action: "start" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "a", toolName: "process", details: { process: info("p1") } } },
    { type: "message", message: { role: "toolResult", toolCallId: "b", toolName: "process", details: { process: info("p2") } } },
    { type: "custom_message", ...notification("p1", "killed", 3_000, { signal: { name: "SIGINT" } }) },
  ]);
  assert.deepEqual(workFor("old"), [], "another branch's work is gone");
  assert.deepEqual(workFor("b"), [], "a result without its start arguments starts nothing");
  assert.deepEqual(shape(workFor("a")), [["p1", "stopped", "killed"]]);
});

test("a turn's stamp moves only when its own calls' work does", () => {
  resetWork();
  noteRenderedResult(processStart("a", "p1"));
  noteRenderedResult(processStart("b", "p2"));
  const before = workStamp(["a"]);
  noteReport(notification("p2", "success", 2));
  assert.equal(workStamp(["a"]), before);
  noteReport(notification("p1", "success", 3));
  assert.notEqual(workStamp(["a"]), before);
  assert.equal(workIn(["a", "b"]).length, 2);
});

test("the clock: a second while a young job runs, a minute once all are old, and a new one does not wait", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10 * 60_000 });
  resetWork();
  let frames = 0;
  const now = Date.now();
  noteRenderedResult({ ...processStart("old", "old"), ui: { requestRender: () => frames++ } });
  noteRenderedResult(processStart("young", "young"));
  const old = workFor("old");
  old[0]!.startTime = now - 6 * 60_000;
  tickFor(old);
  t.mock.timers.tick(1_000);
  assert.equal(frames, 0, "an old job waits out its minute");
  const young = workFor("young");
  young[0]!.startTime = now;
  tickFor(young);
  t.mock.timers.tick(1_000);
  assert.equal(frames, 1);
  tickFor(workFor("young").map((work) => ({ ...work, status: "done" as const })));
  t.mock.timers.tick(60_000);
  assert.equal(frames, 1, "nothing running, nothing scheduled");
  resetWork();
});

test("what a row says for each ending, whatever started the work", async () => {
  const { describeWork } = await import("../src/tools/work-rows.ts");
  const base: LaunchedWork = { key: "k", id: "k", kind: "job", name: "k", status: "running", startTime: 0, reports: [], version: 0 };
  assert.equal(describeWork(base, 12_400), "running 12s");
  assert.equal(describeWork({ ...base, note: "READY matched" }, 185_000), "running 3m05s · READY matched");
  assert.equal(describeWork(base, 3_725_000), "running 1h02m");
  assert.equal(describeWork({ ...base, status: "done", exitCode: 0, endTime: 20_000 }), "exited 0 · 20s");
  assert.equal(describeWork({ ...base, status: "failed", exitCode: 1, endTime: 3_000 }), "exit 1 · 3s");
  assert.equal(describeWork({ ...base, status: "stopped", said: "killed", signal: "SIGTERM", endTime: 3_000 }), "killed SIGTERM · 3s");
  assert.equal(describeWork({ ...base, status: "gone" }), "not running");
  const agent: LaunchedWork = { ...base, kind: "sub-agent", startTime: undefined };
  assert.equal(describeWork({ ...agent, status: "done", said: "completed" }), "completed");
  assert.equal(describeWork({ ...agent, status: "failed", said: "blocker" }), "blocker");
  assert.equal(describeWork({ ...agent, status: "stopped", said: "needs a decision" }), "needs a decision");
});
