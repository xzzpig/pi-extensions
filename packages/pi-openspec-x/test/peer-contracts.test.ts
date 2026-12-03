import { describe, expect, test, vi } from "vitest";
import {
  loadGoalWorkflowPeerFacet,
  readGoalWorkflowService,
  readLogicalGoalSnapshot,
  loadVersionedSandboxService,
  readAppliedSandboxPolicy,
} from "../src/dependencies.ts";

const goal = (service?: unknown, control = 1, guard = 1) => ({
  GOAL_WORKFLOW_CONTROL_VERSION: control,
  GOAL_WORKFLOW_GUARD_VERSION: guard,
  GOAL_WORKFLOW_AUDIT_ADMISSION_VERSION: 1,
  getGoalWorkflowControl: () => service,
  registerGoalWorkflowGuard: () => () => {},
});
const policy = () => ({
  version: 1,
  sessionId: "s",
  generation: 0,
  initialized: false,
  filesystemEnforced: false,
  writeBoundary: { allowWrite: ["/fixture"], denyWrite: [] },
});
const service = (snapshot: unknown = policy()) => ({
  setProfile: vi.fn(),
  getProfile: vi.fn(),
  getPolicySnapshot: () => snapshot,
});

describe("actual installed peer exports (no active user session and no mutations)", () => {
  test("actual v1 goal exports load, but an absent session is not silently substituted", async () => {
    const facet = await loadGoalWorkflowPeerFacet();
    expect(facet.GOAL_WORKFLOW_CONTROL_VERSION).toBe(1);
    expect(facet.GOAL_WORKFLOW_GUARD_VERSION).toBe(1);
    expect(() =>
      readGoalWorkflowService(facet, "never_registered_peer_contract_sid"),
    ).toThrowError(/no workflow service/);
  });
  // Real peer package import includes its SDK/UI graph; this is a cold-load
  // budget, not an extension of any workflow or CLI operation deadline.
  test("actual sandbox exports refuse an absent session without substituting another", async () => {
    await expect(
      loadVersionedSandboxService("never_registered_peer_contract_sid"),
    ).rejects.toMatchObject({ code: "unavailable-session" });
  }, 30_000);
});
describe("classified protocol refusals (explicit boundary fixtures, not runtime evidence)", () => {
  test("missing import, missing methods and unknown module versions are distinguished", async () => {
    await expect(
      loadGoalWorkflowPeerFacet(async () => {
        throw new Error("fixture");
      }),
    ).rejects.toMatchObject({ code: "import-failed" });
    await expect(
      loadGoalWorkflowPeerFacet(async () => ({})),
    ).rejects.toMatchObject({ code: "missing-capability" });
    for (const raw of [goal(undefined, 2), goal(undefined, 1, 2)]) {
      await expect(
        loadGoalWorkflowPeerFacet(async () => raw),
      ).rejects.toMatchObject({ code: "unsupported-version" });
    }
  });
  test("lookup cannot grant control for absent, malformed or unknown-version session services", async () => {
    for (const [raw, code] of [
      [undefined, "unavailable-session"],
      [{ version: 1, getIdentity() {} }, "missing-capability"],
      [
        { version: 2, getIdentity() {}, getSnapshot() {}, request() {} },
        "unsupported-version",
      ],
    ] as const) {
      const facet = await loadGoalWorkflowPeerFacet(async () => goal(raw));
      expect(() => readGoalWorkflowService(facet, "s")).toThrowError(
        expect.objectContaining({ code }),
      );
    }
  });
  test("old sandbox service cannot masquerade as a snapshot-capable service", async () => {
    await expect(
      loadVersionedSandboxService("s", async () => ({
        getSandboxService: () => ({ setProfile() {}, getProfile() {} }),
      })),
    ).rejects.toMatchObject({ code: "missing-capability" });
    await expect(
      loadVersionedSandboxService("s", async () => ({
        getSandboxService: () => service({ ...policy(), version: 2 }),
      })),
    ).rejects.toMatchObject({ code: "unsupported-version" });
  });
  test("snapshot ownership and field consistency are decoded before consumption", () => {
    for (const raw of [
      { ...policy(), sessionId: "foreign" },
      { ...policy(), generation: -1 },
      { ...policy(), filesystemEnforced: true },
      { ...policy(), writeBoundary: { allowWrite: [1], denyWrite: [] } },
    ]) {
      expect(() => readAppliedSandboxPolicy("s", service(raw))).toThrowError(
        expect.objectContaining({ code: "invalid-protocol" }),
      );
    }
  });
  test("snapshot reads select no profile, enable nothing and expose only immutable policy fields", async () => {
    const raw = { ...policy(), unrelated: "NON_SECRET_PRIVATE_MARKER" };
    const native = service(raw);
    const loaded = await loadVersionedSandboxService("s", async () => ({
      getSandboxService: () => native,
    }));
    const snapshot = readAppliedSandboxPolicy("s", loaded);
    expect(snapshot.filesystemEnforced).toBe(false);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.writeBoundary.allowWrite)).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("NON_SECRET_PRIVATE_MARKER");
    raw.writeBoundary.allowWrite.push("/changed");
    expect(snapshot.writeBoundary.allowWrite).toEqual(["/fixture"]);
    expect(native.setProfile).not.toHaveBeenCalled();
    expect(native.getProfile).not.toHaveBeenCalled();
  });
});

describe("logical snapshot protocol (explicit data fixtures, not actual binding evidence)", () => {
  const identity = () => ({
    sessionId: "s",
    goalId: "g",
    status: "active",
    goalRevision: "a".repeat(64),
    focusRevision: 0,
  });
  const snapshot = () => ({
    version: 1,
    identity: identity(),
    objective: "Current logical objective",
    turnBuffered: true,
  });
  test("old services and mismatched or unknown snapshots cannot substitute disk data", () => {
    expect(() =>
      readLogicalGoalSnapshot("s", { getIdentity() {} }),
    ).toThrowError(expect.objectContaining({ code: "missing-capability" }));
    for (const [raw, expected] of [
      [undefined, "unavailable-session"],
      [{ ...snapshot(), version: 2 }, "unsupported-version"],
      [
        { ...snapshot(), identity: { ...identity(), sessionId: "foreign" } },
        "invalid-protocol",
      ],
      [{ ...snapshot(), turnBuffered: "true" }, "invalid-protocol"],
      [{ ...snapshot(), objective: 4 }, "invalid-protocol"],
    ])
      expect(() =>
        readLogicalGoalSnapshot("s", {
          getSnapshot: () => raw,
          getIdentity: identity,
        }),
      ).toThrowError(expect.objectContaining({ code: expected }));
  });
  test("returns immutable selected logical fields and detects a changed identity", () => {
    const raw = { ...snapshot(), privateField: "not returned" };
    const peer = { getSnapshot: () => raw, getIdentity: identity };
    const read = readLogicalGoalSnapshot("s", peer);
    expect(read.objective).toBe(raw.objective);
    expect(read.turnBuffered).toBe(true);
    expect(Object.isFrozen(read)).toBe(true);
    expect(Object.isFrozen(read.identity)).toBe(true);
    expect("privateField" in read).toBe(false);
    expect(() =>
      readLogicalGoalSnapshot("s", {
        ...peer,
        getIdentity: () => ({ ...identity(), goalRevision: "b".repeat(64) }),
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid-protocol" }));
  });
});
