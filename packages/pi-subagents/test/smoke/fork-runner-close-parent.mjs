// The disposable parent uses the real async launch path and a network-free Pi child.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [sdk, root, runId] = process.argv.slice(2);
assert.equal(JSON.parse(fs.readFileSync(path.join(sdk, "package.json"), "utf8")).version, "1.5.2");
for (const name of Object.keys(process.env)) if (name.startsWith("PI_")) delete process.env[name];
Object.assign(process.env, {
	HOME: root,
	USERPROFILE: root,
	PI_CODING_AGENT_DIR: path.join(root, "agent"),
	PI_SUBAGENTS_TEMP_ROOT: path.join(root, "native"),
	PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT: sdk,
});
const { executeAsyncSingle } = await import("../../src/runs/background/async-execution.ts");
const { setChildSessionFactory } = await import("../../src/runs/shared/child-session.ts");
const { makeAgent } = await import("../support/helpers.ts");
const factory = path.join(root, "factory.mjs");
const provider = path.join(root, "provider.mjs");
const waiting = path.join(root, "waiting");
const release = path.join(root, "release");
fs.writeFileSync(factory, `import * as sdk from ${JSON.stringify(path.join(sdk, "dist/index.js"))};
import { createDefaultChildSessionFactory } from ${JSON.stringify(new URL("../../src/runs/shared/child-session.ts", import.meta.url).href)};
export default () => createDefaultChildSessionFactory({ loadPiCodingAgent: async () => ({ ...sdk,
 ModelRuntime: new Proxy(sdk.ModelRuntime, { get(target, key) {
   return key === 'create' ? (options) => target.create({ ...options, refreshOnCreate: false, allowModelNetwork: false,
     authPath: ${JSON.stringify(path.join(root, "auth.json"))}, modelsPath: null, modelsStorePath: ${JSON.stringify(path.join(root, "models-cache.json"))} }) : Reflect.get(target, key);
 } })
}) });
`);
fs.writeFileSync(provider, `import fs from 'node:fs';
import {createAssistantMessageEventStream} from ${JSON.stringify(path.join(sdk, "../pi-ai/dist/index.js"))};
export default function(pi) {
 pi.registerProvider('retirement-local', { api: 'retirement-local', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/offline', models: [
  { id: 'child', name: 'Offline child', api: 'retirement-local', input: ['text'], output: ['text'], cost: {input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:64000, maxTokens:256 }
 ], streamSimple(model, _context, options) {
  const stream = createAssistantMessageEventStream();
  const message = { role:'assistant', api:model.api, provider:model.provider, model:model.id, stopReason:'stop', timestamp:Date.now(),
    content:[{ type:'text', text:'offline runner finished' }], usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}} };
  const finish = () => {
   clearInterval(tick); options?.signal?.removeEventListener('abort', abort);
   stream.push({type:'start',partial:message}); stream.push({type:'done',reason:message.stopReason,message}); stream.end(message);
  };
  const abort = () => { message.stopReason='aborted'; message.content=[]; finish(); };
  const tick = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) finish(); }, 20);
  options?.signal?.addEventListener('abort', abort, {once:true});
  fs.writeFileSync(${JSON.stringify(waiting)}, String(process.pid));
  return stream;
 }});
}
`);
setChildSessionFactory({ create() { throw new Error("Parent must not create the child session"); } }, factory);
const { isError, content, details } = await executeAsyncSingle(runId, {
	agent: "worker",
	task: "Wait for the offline fixture and return a short response.",
	agentConfig: makeAgent("worker", {
		model: "retirement-local/child",
		inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
		subagentOnlyExtensions: [provider],
	}),
	ctx: { pi: { events: { emit() {} } }, cwd: root, currentSessionId: `session-${runId}` },
	artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
	shareEnabled: false,
	sessionRoot: path.join(root, "sessions"),
	maxSubagentDepth: 1,
	acceptance: false,
	timeoutMs: 25_000,
});
assert.notEqual(isError, true, JSON.stringify(content));
assert.ok(details.asyncDir);
const deadline = Date.now() + 14_000;
while (!fs.existsSync(waiting) && Date.now() < deadline) await delay(30);
assert.ok(fs.existsSync(waiting), `Runner never reached the offline provider: ${fs.readFileSync(path.join(details.asyncDir, "status.json"), "utf8")}`);
fs.writeFileSync(path.join(root, "parent-launch.json"), JSON.stringify({ asyncDir: details.asyncDir, parentPid: process.pid }));
// No waits/kill hooks: the parent process ends while the child is actively running.
