import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import registerSandbox from "../src/extension.ts";
import { sandboxManagerFactory } from "../src/sandbox-runtime.ts";
import { getSandboxService } from "../src/service.ts";

const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(
  process.env.OPSX_TEST_SDK_ENTRY ?? "@earendil-works/pi-coding-agent"
);
const originalCreate = sandboxManagerFactory.create;
const keys = [
  "PI_CODING_AGENT_DIR",
  "PI_SUBAGENT_SANDBOX_PROFILE",
  "PI_SUBAGENT_SANDBOX_PROJECT_TRUSTED",
  "PI_SUBAGENT_SANDBOX_IN_PROCESS_CHILD",
  "PI_SUBAGENT_SANDBOX_STARTUP_ACK_PATH",
  "PI_SUBAGENT_SANDBOX_STARTUP_ACK_TOKEN",
  "PI_SUBAGENT_SANDBOX_DIAGNOSTICS_PATH",
  "NODE_USE_ENV_PROXY",
];
const environment = new Map(keys.map((key) => [key, process.env[key]]));
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  sandboxManagerFactory.create = originalCreate;
  for (const [key, value] of environment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

// Real SDK context, real service registry, real sandbox manager. No model turn.
async function fixture(
  options: {
    enabled?: boolean;
    filesystemDisabled?: boolean;
    fail?: boolean;
    failUpdate?: () => boolean;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-policy-snapshot-"));
  roots.push(root);
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir);
  for (const key of keys) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const config = {
    enabled: options.enabled ?? true,
    network: { disabled: true, allowedDomains: [], deniedDomains: [] },
    filesystem: {
      disabled: options.filesystemDisabled ?? false,
      allowWrite: [root],
      denyWrite: [path.join(root, "denied")],
    },
    profiles: {
      strict: {
        filesystem: { allowWrite: [path.join(root, "operator-override")] },
      },
    },
  };
  const configFile = path.join(agentDir, "sandbox.json");
  fs.writeFileSync(configFile, JSON.stringify(config));
  const captured: { manager?: ReturnType<typeof originalCreate> } = {};
  sandboxManagerFactory.create = () => {
    const real = originalCreate();
    captured.manager = real;
    return new Proxy(real, {
      get(target, key) {
        if (key === "initialize" && options.fail)
          return async () => {
            throw new Error("NON_SECRET_TEST_CREDENTIAL_MARKER");
          };
        if (key === "updateConfig" && options.failUpdate?.())
          return () => {
            throw new Error("NON_SECRET_UPDATE_MARKER");
          };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const runtime = await sdk.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: path.join(agentDir, "models-cache.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const profileEvents: unknown[] = [];
  const loader = new sdk.DefaultResourceLoader({
    cwd: root,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [registerSandbox, (pi) => {
      pi.events.on("pi-sandbox:profile-changed:v1", (event) => {
        profileEvents.push(event);
      });
    }],
  });
  await loader.reload();
  const manager = sdk.SessionManager.create(root, path.join(root, "sessions"));
  const { session } = await sdk.createAgentSession({
    cwd: root,
    agentDir,
    modelRuntime: runtime,
    sessionManager: manager,
    resourceLoader: loader,
    settingsManager: sdk.SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
    tools: [],
  });
  const errors: string[] = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
    } finally {
      session.dispose();
    }
  };
  closers.push(close);
  await session.bindExtensions({
    mode: "print",
    onError: (event) => errors.push(event.error),
  });
  assert.deepEqual(errors, []);
  const service = getSandboxService(manager.getSessionId());
  assert.ok(service, "real SDK session_start must publish the service");
  assert.ok(
    captured.manager,
    "extension must create its real per-session manager",
  );
  return {
    root,
    profileEvents,
    engine: captured.manager,
    config,
    configFile,
    service,
    close,
    sessionId: manager.getSessionId(),
    errors,
  };
}

test("disabled service selection never implies effective isolation or enables the manager", async () => {
  const f = await fixture({ enabled: false });
  const before = f.service.getPolicySnapshot();
  const result = await f.service.setProfile("strict");
  assert.equal(result.ok, true);
  assert.match(result.message ?? "", /not enabled/);
  const snapshot = f.service.getPolicySnapshot();
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.sessionId, f.sessionId);
  assert.equal(snapshot.selectedProfile, "strict");
  assert.equal(snapshot.initialized, false);
  assert.equal(snapshot.filesystemEnforced, false);
  assert.ok(snapshot.generation > before.generation);
});

test("real initialized runtime exposes applied filesystem boundaries only", async () => {
  const f = await fixture();
  const snapshot = f.service.getPolicySnapshot();
  assert.equal(snapshot.initialized, true);
  assert.equal(snapshot.filesystemEnforced, true);
  assert.deepEqual(snapshot.writeBoundary, {
    allowWrite: f.engine.getFsWriteConfig().allowOnly,
    denyWrite: f.engine.getFsWriteConfig().denyWithinAllow,
  });
  assert.ok(snapshot.writeBoundary.allowWrite.includes(f.root));
  assert.ok(
    snapshot.writeBoundary.denyWrite.includes(path.join(f.root, "denied")),
  );
  assert.deepEqual(
    Object.keys(snapshot).sort(),
    [
      "filesystemEnforced",
      "generation",
      "initialized",
      "sessionId",
      "version",
      "writeBoundary",
    ].sort(),
  );
});

test("filesystem.disabled remains an opt-out even with a selected profile", async () => {
  const f = await fixture({ filesystemDisabled: true });
  assert.equal((await f.service.setProfile("strict")).ok, true);
  const snapshot = f.service.getPolicySnapshot();
  assert.equal(snapshot.initialized, true);
  assert.equal(snapshot.filesystemEnforced, false);
  assert.deepEqual(snapshot.writeBoundary, {
    allowWrite: ["/"],
    denyWrite: [],
  });
});

test("snapshots are frozen copies and repeated reads do not change generation", async () => {
  const f = await fixture();
  const a = f.service.getPolicySnapshot();
  const b = f.service.getPolicySnapshot();
  assert.notEqual(a, b);
  assert.equal(a.generation, b.generation);
  assert.ok(Object.isFrozen(a));
  assert.ok(Object.isFrozen(a.writeBoundary));
  assert.ok(Object.isFrozen(a.writeBoundary.allowWrite));
  assert.throws(() => Object.assign(a, { initialized: false }), TypeError);
  assert.throws(
    () =>
      Reflect.apply(Array.prototype.push, a.writeBoundary.allowWrite, [
        "/escape",
      ]),
    TypeError,
  );
  assert.deepEqual(f.service.getPolicySnapshot(), b);
});

test("disk edits are not misreported as already-applied policy", async () => {
  const f = await fixture();
  const before = f.service.getPolicySnapshot();
  f.config.filesystem.allowWrite = [path.join(f.root, "edited-on-disk")];
  fs.writeFileSync(f.configFile, JSON.stringify(f.config));
  assert.deepEqual(f.service.getPolicySnapshot(), before);
  assert.equal((await f.service.setProfile(undefined)).ok, true);
  const after = f.service.getPolicySnapshot();
  assert.ok(
    after.writeBoundary.allowWrite.includes(
      path.join(f.root, "edited-on-disk"),
    ),
  );
  assert.ok(after.generation > before.generation);
});

test("user-defined same-name profile is the actual runtime policy", async () => {
  const f = await fixture();
  const before = f.service.getPolicySnapshot();
  const beforeApplied = f.engine.getFsWriteConfig();
  assert.equal((await f.service.setProfile("strict")).ok, true);
  const after = f.service.getPolicySnapshot();
  assert.ok(
    after.writeBoundary.allowWrite.includes(
      path.join(f.root, "operator-override"),
    ),
  );
  assert.ok(after.generation > before.generation);
  assert.deepEqual(before.writeBoundary, {
    allowWrite: beforeApplied.allowOnly,
    denyWrite: beforeApplied.denyWithinAllow,
  });
  assert.deepEqual(after.writeBoundary, {
    allowWrite: f.engine.getFsWriteConfig().allowOnly,
    denyWrite: f.engine.getFsWriteConfig().denyWithinAllow,
  });
});

test("initialization failure is unavailable and does not leak raw error contents", async () => {
  const f = await fixture({ fail: true });
  const snapshot = f.service.getPolicySnapshot();
  assert.equal(snapshot.initialized, false);
  assert.equal(snapshot.filesystemEnforced, false);
  assert.match(snapshot.startupError ?? "", /failed/);
  assert.equal(
    JSON.stringify(snapshot).includes("NON_SECRET_TEST_CREDENTIAL_MARKER"),
    false,
  );
});

test("unregistered service lookup and previously-held getter cannot read stale policy", async () => {
  const f = await fixture();
  const old = f.service;
  await f.close();
  assert.equal(getSandboxService(f.sessionId), undefined);
  assert.throws(() => old.getPolicySnapshot(), /inactive/);
});

test("pending initialization and reset followed by update cannot pretend to be initialized", async () => {
  const { createPolicySnapshotController } = await import(
    "../src/fork-policy-snapshot.ts"
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-policy-pending-"));
  roots.push(root);
  const real = originalCreate();
  const release = Promise.withResolvers<void>();
  const delayed = new Proxy(real, {
    get(target, key) {
      if (key === "initialize")
        return async (...args: Parameters<typeof real.initialize>) => {
          await release.promise;
          return real.initialize(...args);
        };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const controller = createPolicySnapshotController(() => ({
    enabled: true,
    initialized: true,
    selectedProfile: undefined,
    startupError: undefined,
  }));
  const observed = controller.observe(delayed);
  const sessionId = `pending-${path.basename(root)}`;
  const dispose = controller.publish(sessionId, {
    getProfile: () => undefined,
    listProfiles: () => [],
    setProfile: async () => ({ ok: true }),
  });
  const service = getSandboxService(sessionId)!;
  const config = {
    network: { disabled: true, allowedDomains: [], deniedDomains: [] },
    filesystem: {
      allowRead: [],
      denyRead: [],
      allowWrite: [root],
      denyWrite: [],
    },
  };
  const initialization = observed.initialize(config);
  try {
    assert.equal(service.getPolicySnapshot().initialized, false);
    release.resolve();
    await initialization;
    const initialized = service.getPolicySnapshot();
    assert.equal(initialized.initialized, true);
    await observed.reset();
    observed.updateConfig(config);
    const reset = service.getPolicySnapshot();
    assert.ok(
      real.getConfig(),
      "configuration exists again but no new initialization occurred",
    );
    assert.equal(reset.initialized, false);
    assert.equal(reset.filesystemEnforced, false);
    assert.ok(reset.generation > initialized.generation);
  } finally {
    release.resolve();
    try {
      await initialization;
    } finally {
      dispose();
      await observed.reset();
    }
  }
});

test("failed refresh cannot leave the previous runtime advertised as effective", async () => {
  let fail = false;
  const f = await fixture({ failUpdate: () => fail });
  const before = f.service.getPolicySnapshot();
  assert.equal(before.filesystemEnforced, true);
  fail = true;
  const result = await f.service.setProfile("strict");
  assert.equal(f.profileEvents.length, 2);
  assert.equal(result.ok, false);
  const after = f.service.getPolicySnapshot();
  assert.equal(after.initialized, false);
  assert.equal(after.filesystemEnforced, false);
  assert.equal(
    after.selectedProfile,
    undefined,
    "failed selection retains the previous profile",
  );
  assert.ok(after.generation > before.generation);
  assert.ok(after.startupError);
  assert.equal(
    JSON.stringify(after).includes("NON_SECRET_UPDATE_MARKER"),
    false,
  );
});

test("invalid profile selection changes neither actual policy nor generation", async () => {
  const f = await fixture();
  const before = f.service.getPolicySnapshot();
  assert.equal((await f.service.setProfile("../escape")).ok, false);
  assert.equal((await f.service.setProfile("missing")).ok, false);
  assert.deepEqual(f.service.getPolicySnapshot(), before);
});

test("a superseded registry service cannot keep reading the former runtime", async () => {
  const f = await fixture();
  const { registerSandboxService } = await import("../src/service.ts");
  const remove = registerSandboxService(f.sessionId, { ...f.service });
  try {
    assert.throws(() => f.service.getPolicySnapshot(), /inactive/);
  } finally {
    remove();
  }
});

test("overlapping initialize/reset cannot resurrect readiness through a later config update", async () => {
  const { createPolicySnapshotController } = await import(
    "../src/fork-policy-snapshot.ts"
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-policy-overlap-"));
  roots.push(root);
  const controller = createPolicySnapshotController(() => ({
    enabled: true,
    initialized: true,
    selectedProfile: undefined,
    startupError: undefined,
  }));
  const manager = controller.observe(originalCreate());
  const sessionId = `overlap-${path.basename(root)}`;
  const dispose = controller.publish(sessionId, {
    getProfile: () => undefined,
    listProfiles: () => [],
    setProfile: async () => ({ ok: true }),
  });
  const config = {
    network: { disabled: true, allowedDomains: [], deniedDomains: [] },
    filesystem: {
      allowRead: [],
      denyRead: [],
      allowWrite: [root],
      denyWrite: [],
    },
  };
  try {
    await Promise.all([manager.initialize(config), manager.reset()]);
    manager.updateConfig(config);
    assert.equal(
      getSandboxService(sessionId)!.getPolicySnapshot().initialized,
      false,
    );
  } finally {
    dispose();
    await manager.reset();
  }
});

test("announces service availability and every settled selection", async () => {
  const f = await fixture({ enabled: false });
  const event = { sessionId: f.sessionId };
  assert.deepEqual(f.profileEvents, [event]);
  await f.service.setProfile("strict");
  await f.service.setProfile("strict");
  await f.service.setProfile("missing");
  assert.deepEqual(f.profileEvents, Array(4).fill(event));
  await f.service.setProfile(undefined);
  assert.deepEqual(f.profileEvents, Array(5).fill(event));
  await f.close();
  await f.service.setProfile(undefined);
  assert.equal(f.profileEvents.length, 5);
});

test('only the live publisher notifies, even across same-ID replacement', async () => {
  const { createPolicySnapshotController } = await import('../src/fork-policy-snapshot.ts');
  const make = () => createPolicySnapshotController(() => ({ enabled:false, initialized:false,selectedProfile:undefined,startupError:undefined }));
  const events:string[]=[];
  const available:boolean[]=[];
  const notify=(id:string)=>{events.push(id);available.push(!!getSandboxService(id))};
  const gate=Promise.withResolvers<void>();
  const service={getProfile:()=>undefined,listProfiles:()=>[],setProfile:async()=>({ok:true})};
  const id='replace-profile';
  const first=make().publish(id,{...service,setProfile:async()=>{await gate.promise;return {ok:true}}},notify);
  const pending=getSandboxService(id)!.setProfile('dev');
  const second=make().publish(id,service,notify);
  try {
    gate.resolve();await pending;
    assert.deepEqual(events,[id,id]);
    await getSandboxService(id)!.setProfile(undefined);
    assert.deepEqual(events,[id,id,id]);assert.deepEqual(available,[true,true,true]);
    const empty=make().publish('',service,notify);empty();assert.equal(events.length,3);
  } finally {first();second()}
});
