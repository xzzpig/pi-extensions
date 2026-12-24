import { expect, test } from "vitest";
import { ModeTransaction } from "../src/mode-transaction.ts";

/** Explicit port fault fixture, NOT actual sandbox/runtime isolation evidence. */
function fixture() {
  let profile: string | undefined = "operator",
    generation = 1,
    identity: string | null = "operator-role",
    epoch = 1;
  let failWrite = false,
    failRestore = false,
    isolated = true,
    commitFailure = false;
  let duringCommit = async () => {};
  const writes: Array<string | null> = [],
    selections: Array<string | undefined> = [],
    commits: string[] = [];
  const service = {
    async setProfile(value: string | undefined) {
      selections.push(value);
      if (failRestore && value === "operator")
        return { ok: false, message: "restore failed" };
      profile = value;
      generation++;
      return { ok: true };
    },
    getProfile: () => profile,
    listProfiles: () => [],
    getPolicySnapshot: () => ({
      version: 1 as const,
      sessionId: "s",
      generation,
      selectedProfile: profile,
      initialized: true,
      filesystemEnforced: profile?.startsWith("opsx-") ? isolated : true,
      writeBoundary: {
        allowWrite: profile?.startsWith("opsx-") ? ["openspec/**"] : ["src/**"],
        denyWrite: [],
      },
    }),
  };
  const tx = new ModeTransaction({
    service,
    context: () => ({
      sessionId: "s",
      flowInstanceId: "i",
      contextEpoch: epoch,
    }),
    readIdentity: () => identity,
    writeIdentity(value) {
      if (failWrite && value?.startsWith("opsx-"))
        throw new Error("identity append failed");
      writes.push(value);
      identity = value;
    },
    async commit(mode) {
      commits.push(mode);
      await duringCommit();
      if (commitFailure) throw new Error("commit failed");
    },
  });
  return {
    tx,
    service,
    writes,
    selections,
    commits,
    profile: () => profile,
    identity: () => identity,
    noIsolation: () => {
      isolated = false;
    },
    failWrite: () => {
      failWrite = true;
    },
    failRestore: () => {
      failRestore = true;
    },
    failCommit: () => {
      commitFailure = true;
    },
    duringCommit: (f: () => Promise<void>) => {
      duringCommit = f;
    },
    nextEpoch: () => {
      epoch++;
    },
    newIdentity: (value: string | null) => {
      identity = value;
    },
  };
}
test("plan then agent retains the original operator baseline and release restores it", async () => {
  const f = fixture();
  expect((await f.tx.enter("plan")).ok).toBe(true);
  expect(f.identity()).toBe("opsx-planner");
  expect((await f.tx.enter("agent")).ok).toBe(true);
  expect(f.tx.currentLease()?.baselinePolicy.selectedProfile).toBe("operator");
  expect(f.tx.currentLease()?.baselineIdentity).toBe("operator-role");
  expect((await f.tx.release()).ok).toBe(true);
  expect(f.profile()).toBe("operator");
  expect(f.identity()).toBe("operator-role");
});
test("direct releases planner before committing and never disables operator isolation", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  f.duringCommit(async () => {
    expect(f.profile()).toBe("operator");
    expect(f.identity()).toBe("operator-role");
  });
  expect((await f.tx.enter("direct")).ok).toBe(true);
  expect(f.selections).toEqual(["opsx-planner", "operator"]);
  expect(f.tx.currentLease()).toBeUndefined();
});
test("a fresh direct transaction leaves all profile and identity state untouched", async () => {
  const f = fixture();
  expect((await f.tx.enter("direct")).ok).toBe(true);
  expect(f.selections).toEqual([]);
  expect(f.writes).toEqual([]);
});
test("selection success without effective isolation refuses execution and restores baseline", async () => {
  const f = fixture();
  f.noIsolation();
  const r = await f.tx.enter("plan");
  expect(r.ok).toBe(false);
  expect(f.commits).toEqual([]);
  expect(f.profile()).toBe("operator");
  expect(f.identity()).toBe("operator-role");
  expect(f.selections).not.toContain(undefined);
});
test("identity append failure rolls the selected profile back", async () => {
  const f = fixture();
  f.failWrite();
  const r = await f.tx.enter("plan");
  expect(r).toMatchObject({ ok: false, cleanupFailed: false });
  expect(f.commits).toEqual([]);
  expect(f.profile()).toBe("operator");
});
test("unconfirmed committed event restores pre-state", async () => {
  const f = fixture();
  f.failCommit();
  expect(await f.tx.enter("plan")).toMatchObject({
    ok: false,
    cleanupFailed: false,
  });
  expect(f.identity()).toBe("operator-role");
  expect(f.profile()).toBe("operator");
});
test("failed agent handoff restores planner, not a new operator baseline", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  f.failCommit();
  expect(await f.tx.enter("agent")).toMatchObject({
    ok: false,
    cleanupFailed: false,
  });
  expect(f.identity()).toBe("opsx-planner");
  expect(f.profile()).toBe("opsx-planner");
  expect(f.tx.currentLease()?.baselinePolicy.selectedProfile).toBe("operator");
  expect((await f.tx.release()).ok).toBe(true);
  expect(f.profile()).toBe("operator");
});
test("restore failure retains an observable cleanup-failed lease", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  f.failRestore();
  expect(await f.tx.release()).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  expect(f.tx.currentLease()).toBeDefined();
});
test("operator profile changes during commit are never overwritten by rollback", async () => {
  const f = fixture();
  f.duringCommit(async () => {
    await f.service.setProfile("operator-new");
  });
  expect(await f.tx.enter("plan")).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  expect(f.profile()).toBe("operator-new");
  expect(await f.tx.release()).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  expect(f.profile()).toBe("operator-new");
});
test("generation changes with an unchanged profile also revoke cleanup ownership", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  await f.service.setProfile("opsx-planner");
  expect(await f.tx.release()).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  expect(f.selections).toEqual(["opsx-planner", "opsx-planner"]);
});

test("a null original identity survives planner to agent handoff", async () => {
  const f = fixture();
  f.newIdentity(null);
  await f.tx.enter("plan");
  await f.tx.enter("agent");
  expect(f.tx.currentLease()?.baselineIdentity).toBeNull();
  await f.tx.release();
  expect(f.identity()).toBeNull();
});
test("repeating the same mode does not reselect or recommit", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  await f.tx.enter("plan");
  expect(f.selections).toEqual(["opsx-planner"]);
  expect(f.commits).toEqual(["plan"]);
});
test("branch cleanup restores only the owned profile, never old branch identity", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  f.nextEpoch();
  f.newIdentity("new-branch-role");
  const count = f.writes.length;
  expect((await f.tx.release({ preserveIdentity: true })).ok).toBe(true);
  expect(f.profile()).toBe("operator");
  expect(f.identity()).toBe("new-branch-role");
  expect(f.writes).toHaveLength(count);
});
test("a thrown selection after applying the profile is rolled back", async () => {
  const f = fixture(),
    set = f.service.setProfile;
  f.service.setProfile = async (value) => {
    const result = await set(value);
    if (value === "opsx-planner") throw new Error("after apply");
    return result;
  };
  expect(await f.tx.enter("plan")).toMatchObject({
    ok: false,
    cleanupFailed: false,
  });
  expect(f.profile()).toBe("operator");
  expect(f.identity()).toBe("operator-role");
});
test("unknown snapshot state remains cleanup-failed until it can be read again", async () => {
  const f = fixture(),
    snapshot = f.service.getPolicySnapshot,
    set = f.service.setProfile;
  f.service.setProfile = async (value) => {
    const result = await set(value);
    if (value === "opsx-planner")
      Reflect.set(f.service, "getPolicySnapshot", () => {
        throw new Error("unavailable snapshot");
      });
    return result;
  };
  expect(await f.tx.enter("plan")).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  expect(await f.tx.release()).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  f.service.getPolicySnapshot = snapshot;
  expect((await f.tx.release()).ok).toBe(true);
  expect(f.profile()).toBe("operator");
});

test("unknown snapshot protocol refuses before profile selection", async () => {
  const f = fixture(),
    snapshot = f.service.getPolicySnapshot;
  Reflect.set(f.service, "getPolicySnapshot", () => ({
    ...snapshot(),
    version: 99,
  }));
  expect(await f.tx.enter("plan")).toMatchObject({ ok: false });
  expect(f.selections).toEqual([]);
  expect(f.commits).toEqual([]);
});
test("epoch changes during commit never append the old identity on the new context", async () => {
  const f = fixture();
  f.duringCommit(async () => {
    f.nextEpoch();
    f.newIdentity("new-branch-role");
  });
  expect(await f.tx.enter("plan")).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  expect(f.identity()).toBe("new-branch-role");
  expect(f.writes).toEqual(["opsx-planner"]);
});

test("an uninitialized disabled service is not enabled to enter restricted mode", async () => {
  const f = fixture(),
    snapshot = f.service.getPolicySnapshot;
  Reflect.set(f.service, "getPolicySnapshot", () => ({
    ...snapshot(),
    initialized: false,
    filesystemEnforced: false,
  }));
  expect(await f.tx.enter("plan")).toMatchObject({
    ok: false,
    cleanupFailed: false,
  });
  expect(f.commits).toEqual([]);
  expect(f.profile()).toBe("operator");
  expect(f.identity()).toBe("operator-role");
});

test("keeping a confirmed new policy releases only owned identity and never selects a profile", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  await f.service.setProfile("operator-new");
  const before = [...f.selections];
  const normal = await f.tx.release();
  expect(normal).toMatchObject({ ok: false, cleanupFailed: true });
  const offer = f.tx.keepSelectionOffer()!;
  expect(offer.policy.selectedProfile).toBe("operator-new");
  expect(await f.tx.release({ keepSelection: offer })).toMatchObject({
    ok: true,
    keptPolicy: true,
  });
  expect(f.identity()).toBe("operator-role");
  expect(f.profile()).toBe("operator-new");
  expect(f.tx.currentLease()).toBeUndefined();
  expect(f.selections).toEqual(before);
});

test("a stale confirmation cannot release a new generation or overwrite a new identity", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  await f.service.setProfile("operator-new");
  const stale = f.tx.keepSelectionOffer()!;
  await f.service.setProfile("operator-latest");
  f.newIdentity("operator-latest-role");
  expect(await f.tx.release({ keepSelection: stale })).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  expect(f.identity()).toBe("operator-latest-role");
  const fresh = f.tx.keepSelectionOffer()!;
  expect(await f.tx.release({ keepSelection: fresh })).toMatchObject({
    ok: true,
    keptPolicy: true,
  });
  expect(f.identity()).toBe("operator-latest-role");
  expect(f.profile()).toBe("operator-latest");
  expect(f.writes).toEqual(["opsx-planner"]);
});

test("detached confirmation keeps the prior process policy without reading or writing replacement identity", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  f.nextEpoch();
  await f.service.setProfile("replacement-policy");
  f.newIdentity("replacement-identity");
  const offer = f.tx.keepSelectionOffer(true)!;
  expect(offer).toMatchObject({ detached: true, identity: null });
  expect(await f.tx.release({ keepSelection: offer })).toMatchObject({
    ok: false,
    cleanupFailed: true,
  });
  expect(
    await f.tx.release({ preserveIdentity: true, keepSelection: offer }),
  ).toMatchObject({ ok: true, keptPolicy: true });
  expect(f.writes).toEqual(["opsx-planner"]);
  expect(f.identity()).toBe("replacement-identity");
  expect(f.profile()).toBe("replacement-policy");
});

test("cleanup restores the still-owned policy without writing a replaced role", async () => {
  const f = fixture();
  await f.tx.enter("plan");
  f.newIdentity("operator-latest-role");
  expect(await f.tx.release({ preserveReplacedIdentity: true })).toMatchObject({
    ok: true,
  });
  expect(f.profile()).toBe("operator");
  expect(f.identity()).toBe("operator-latest-role");
  expect(f.writes).toEqual(["opsx-planner"]);
  expect(f.tx.currentLease()).toBeUndefined();
});

test.each(["plan", "agent"] as const)(
  "joint %s cleanup does not reauthorize the intermediate profile",
  async (mode) => {
    const f = fixture();
    await f.tx.enter(mode);
    const lease = f.tx.currentLease()!;
    await f.service.setProfile("opsx-explore");
    expect(f.tx.hasValidLease()).toBe(false);
    await f.service.setProfile(lease.baselinePolicy.selectedProfile);
    expect(f.tx.hasValidLease()).toBe(false);
    expect(
      await f.tx.release({ keepSelection: f.tx.keepSelectionOffer() }),
    ).toMatchObject({ ok: true, keptPolicy: true });
    expect(f.selections.slice(1)).toEqual(["opsx-explore", "operator"]);
    expect(f.tx.currentLease()).toBeUndefined();
    expect(f.identity()).toBe("operator-role");
  },
);
