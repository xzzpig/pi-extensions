import { isDeepStrictEqual } from "node:util";
import {
  readAppliedSandboxPolicy,
  loadVersionedSandboxService,
} from "./dependencies.ts";

type VersionedSandboxService = Awaited<
  ReturnType<typeof loadVersionedSandboxService>
>;
type AppliedPolicy = ReturnType<typeof readAppliedSandboxPolicy>;

export interface ModeOwner {
  sessionId: string;
  flowInstanceId: string;
  contextEpoch: number;
}
export interface ModeLease {
  readonly owner: Readonly<ModeOwner>;
  readonly baselineIdentity: string | null;
  readonly baselinePolicy: AppliedPolicy;
  readonly expectedIdentity: string | null;
  readonly expectedPolicy: AppliedPolicy;
}
export interface KeepModeSelection {
  readonly owner: Readonly<ModeOwner>;
  readonly policy: AppliedPolicy;
  readonly identity: string | null;
  readonly detached: boolean;
}
export interface ModeReleaseOptions {
  preserveIdentity?: boolean;
  /** On a live owning branch, leave a replacement role alone. */
  preserveReplacedIdentity?: boolean;
  keepSelection?: KeepModeSelection;
}
export type TransactionMode = "plan" | "agent" | "direct";
export type ModeTransactionResult =
  | {
      ok: true;
      lease: ModeLease | undefined;
      policy: AppliedPolicy | undefined;
      keptPolicy?: boolean;
    }
  | {
      ok: false;
      cleanupFailed: boolean;
      reason: string;
      lease: ModeLease | undefined;
      keptPolicy?: boolean;
    };
export interface ModeTransactionPorts {
  context(): ModeOwner;
  service: VersionedSandboxService;
  /** Only the current branch; never the session-wide entry array. */
  readIdentity(): string | null;
  /** Must confirm the requested identity in the canonical session. */
  writeIdentity(identity: string | null): void;
  /** Must confirm the committed event on the current branch before returning. */
  commit(
    mode: TransactionMode,
    lease: ModeLease | undefined,
    transition?: { releasedBeforeCommit: boolean },
  ): Promise<void>;
}
const profiles = { plan: "opsx-planner", agent: "opsx-agent" } as const;

/** In-process ownership. A restored flow must never instantiate an old lease. */
export class ModeTransaction {
  private lease: ModeLease | undefined;
  private busy = false;
  private pendingSelection:
    | {
        owner: ModeOwner;
        before: AppliedPolicy;
        identity: string | null;
        previous: ModeLease | undefined;
        desired: string;
      }
    | undefined;
  private captureSelection(): ModeLease | undefined {
    const pending = this.pendingSelection;
    if (!pending) return undefined;
    const now = this.policy(pending.owner.sessionId);
    if (
      now.selectedProfile === pending.desired &&
      now.generation > pending.before.generation
    ) {
      const lease = {
        owner: pending.owner,
        baselineIdentity: pending.previous
          ? pending.previous.baselineIdentity
          : pending.identity,
        baselinePolicy: pending.previous?.baselinePolicy ?? pending.before,
        expectedIdentity: pending.desired,
        expectedPolicy: now,
      };
      this.lease = lease;
      return lease;
    }
    if (
      now.selectedProfile === pending.before.selectedProfile &&
      now.initialized === pending.before.initialized &&
      now.filesystemEnforced === pending.before.filesystemEnforced &&
      isDeepStrictEqual(now.writeBoundary, pending.before.writeBoundary)
    )
      return undefined;
    throw new Error(
      "Profile selection outcome is unknown; operator state was preserved.",
    );
  }
  constructor(private readonly ports: ModeTransactionPorts) {}
  currentLease(): ModeLease | undefined {
    return this.lease ? structuredClone(this.lease) : undefined;
  }
  /** Refresh ownership only across our own additive policy change. */
  async withWriteGuard<T>(operation: () => Promise<T>): Promise<T> {
    const lease = this.lease;
    const owned = lease && this.hasValidLease();
    try {
      return await operation();
    } finally {
      if (owned && this.lease === lease) {
        const policy = this.policy(lease.owner.sessionId);
        if (
          policy.selectedProfile === lease.expectedPolicy.selectedProfile &&
          this.ports.readIdentity() === lease.expectedIdentity &&
          policy.generation <= lease.expectedPolicy.generation + 1
        ) {
          this.lease = { ...lease, expectedPolicy: policy };
        }
      }
    }
  }
  hasValidLease(): boolean {
    if (!this.lease || this.pendingSelection || this.busy) return false;
    try {
      this.current(this.lease.owner);
      this.matches(this.lease);
      const p = this.policy();
      return p.initialized && p.filesystemEnforced && !p.startupError;
    } catch {
      return false;
    }
  }
  /** Planning may continue under refreshed policy; this grants no right to restore it. */
  hasCurrentPlanningPolicy(): boolean {
    const lease = this.lease;
    if (
      !lease ||
      lease.expectedIdentity !== profiles.plan ||
      this.pendingSelection ||
      this.busy
    )
      return false;
    try {
      this.current(lease.owner);
      const policy = this.policy(lease.owner.sessionId);
      return (
        this.ports.readIdentity() === lease.expectedIdentity &&
        policy.selectedProfile === lease.expectedPolicy.selectedProfile &&
        policy.initialized &&
        policy.filesystemEnforced &&
        !policy.startupError
      );
    } catch {
      return false;
    }
  }
  private policy(sessionId?: string) {
    return readAppliedSandboxPolicy(
      sessionId ?? this.ports.context().sessionId,
      this.ports.service,
    );
  }
  private current(owner: ModeOwner) {
    if (!isDeepStrictEqual(this.ports.context(), owner))
      throw new Error("Mode context changed.");
  }
  private matches(
    lease: ModeLease,
    unwrittenIdentity?: string | null,
    preserveIdentity = false,
  ) {
    const policy = this.policy(lease.owner.sessionId),
      identity = preserveIdentity ? undefined : this.ports.readIdentity();
    if (
      policy.selectedProfile !== lease.expectedPolicy.selectedProfile ||
      policy.generation !== lease.expectedPolicy.generation ||
      (!preserveIdentity &&
        identity !== lease.expectedIdentity &&
        identity !== unwrittenIdentity)
    )
      throw new Error(
        "Mode ownership changed; the operator's new selection was preserved.",
      );
  }
  private async restore(
    lease: ModeLease,
    preserveIdentity = false,
    target = { policy: lease.baselinePolicy, identity: lease.baselineIdentity },
    allowUnwritten = false,
  ) {
    this.matches(
      lease,
      allowUnwritten ? target.identity : undefined,
      preserveIdentity,
    );
    const result = await this.ports.service.setProfile(
      target.policy.selectedProfile,
    );
    if (!result.ok)
      throw new Error(result.message ?? "Original profile restoration failed.");
    const policy = this.policy(lease.owner.sessionId);
    if (
      policy.selectedProfile !== target.policy.selectedProfile ||
      policy.initialized !== target.policy.initialized ||
      policy.filesystemEnforced !== target.policy.filesystemEnforced ||
      !isDeepStrictEqual(policy.writeBoundary, target.policy.writeBoundary)
    )
      throw new Error("Original effective policy was not restored.");
    // Retain ownership of the restored profile if identity restoration fails, so
    // a retry can complete cleanup without treating our own restore as a user edit.
    this.lease = { ...lease, expectedPolicy: policy };
    if (!preserveIdentity) {
      this.current(lease.owner);
      const identity = this.ports.readIdentity();
      if (identity !== lease.expectedIdentity && identity !== target.identity)
        throw new Error("Agent identity changed during profile restoration.");
      try {
        this.ports.writeIdentity(target.identity);
      } finally {
        const after = this.ports.readIdentity();
        if (after === target.identity && this.lease)
          this.lease = { ...this.lease, expectedIdentity: after };
      }
      if (this.ports.readIdentity() !== target.identity)
        throw new Error("Identity restoration was not confirmed.");
    }
    this.lease = undefined;
  }
  async enter(mode: TransactionMode): Promise<ModeTransactionResult> {
    if (this.pendingSelection)
      return {
        ok: false,
        cleanupFailed: true,
        reason:
          "An unresolved profile selection requires cleanup before another transition.",
        lease: this.currentLease(),
      };
    if (this.busy)
      return {
        ok: false,
        cleanupFailed: false,
        reason: "A mode transaction is already running.",
        lease: this.currentLease(),
      };
    this.busy = true;
    let attempted: ModeLease | undefined;
    let rollback:
      | { policy: AppliedPolicy; identity: string | null }
      | undefined;
    const previous = this.lease;
    try {
      const owner = { ...this.ports.context() };
      if (this.lease) {
        this.current(this.lease.owner);
        this.matches(this.lease);
      }
      if (mode === "direct") {
        const releasedBeforeCommit = Boolean(this.lease);
        if (this.lease) await this.restore(this.lease);
        this.current(owner);
        await this.ports.commit(mode, undefined, { releasedBeforeCommit });
        this.current(owner);
        return { ok: true, lease: undefined, policy: undefined };
      }
      if (this.lease?.expectedIdentity === profiles[mode])
        return { ok: true, lease: this.currentLease(), policy: this.policy() };
      const before = this.policy(),
        identity = this.ports.readIdentity();
      rollback = { policy: before, identity };
      this.pendingSelection = {
        owner,
        before,
        identity,
        previous: this.lease,
        desired: profiles[mode],
      };
      const result = await this.ports.service.setProfile(profiles[mode]);
      const policy = this.policy();
      attempted = this.captureSelection();
      this.pendingSelection = undefined;
      this.current(owner);
      if (!result.ok)
        throw new Error(result.message ?? "Profile selection failed.");
      if (
        !attempted ||
        !policy.initialized ||
        !policy.filesystemEnforced ||
        policy.startupError
      )
        throw new Error(
          "Selected profile has no confirmed filesystem isolation.",
        );
      if (
        this.ports.service.getProfile() !== policy.selectedProfile ||
        this.ports.readIdentity() !== identity
      )
        throw new Error(
          "Profile or identity changed while selecting the mode.",
        );
      this.ports.writeIdentity(attempted.expectedIdentity);
      if (this.ports.readIdentity() !== attempted.expectedIdentity)
        throw new Error("Mode identity append was not confirmed.");
      this.matches(attempted);
      await this.ports.commit(mode, structuredClone(attempted));
      this.current(owner);
      this.matches(attempted);
      return { ok: true, lease: this.currentLease(), policy };
    } catch (error) {
      let cleanupFailed = false;
      if (this.pendingSelection) {
        try {
          attempted = this.captureSelection();
          this.pendingSelection = undefined;
        } catch {
          cleanupFailed = true;
        }
      }
      try {
        if (attempted) {
          await this.restore(attempted, false, rollback, true);
          if (previous)
            this.lease = { ...previous, expectedPolicy: this.policy() };
        } else if (this.lease) this.matches(this.lease);
      } catch {
        cleanupFailed = true;
      }
      return {
        ok: false,
        cleanupFailed,
        reason:
          error instanceof Error ? error.message : "Mode transaction failed.",
        lease: this.currentLease(),
      };
    } finally {
      this.busy = false;
    }
  }
  keepSelectionOffer(detached = false): KeepModeSelection | undefined {
    if (!this.lease || this.pendingSelection || this.busy) return;
    if (!detached) this.current(this.lease.owner);
    const policy = this.policy(this.lease.owner.sessionId),
      identity = detached ? null : this.ports.readIdentity();
    if (
      policy.generation === this.lease.expectedPolicy.generation &&
      policy.selectedProfile === this.lease.expectedPolicy.selectedProfile &&
      (detached || identity === this.lease.expectedIdentity)
    )
      return;
    return Object.freeze({
      owner: Object.freeze({ ...this.lease.owner }),
      policy,
      identity,
      detached,
    });
  }
  private keepSelection(
    lease: ModeLease,
    expected: KeepModeSelection,
    detached: boolean,
  ) {
    if (!detached) this.current(lease.owner);
    const policy = this.policy(lease.owner.sessionId),
      identity = detached ? null : this.ports.readIdentity();
    if (
      !isDeepStrictEqual(expected, {
        owner: lease.owner,
        policy,
        identity,
        detached,
      })
    )
      throw new Error(
        "The policy or identity changed after confirmation was offered; retry cleanup.",
      );
    // If the operator changed identity too, it no longer belongs to this lease.
    if (
      !detached &&
      identity === lease.expectedIdentity &&
      identity !== lease.baselineIdentity
    ) {
      this.ports.writeIdentity(lease.baselineIdentity);
      if (this.ports.readIdentity() !== lease.baselineIdentity)
        throw new Error("Original role restoration was not confirmed.");
    }
    if (!detached) this.current(lease.owner);
    if (!isDeepStrictEqual(policy, this.policy(lease.owner.sessionId)))
      throw new Error(
        "Policy changed during cleanup; retry without changing the operator selection.",
      );
    this.lease = undefined;
    return policy;
  }
  async release(
    options: ModeReleaseOptions = {},
  ): Promise<ModeTransactionResult> {
    if (this.busy)
      return {
        ok: false,
        cleanupFailed: true,
        reason: "Mode transaction is busy; cleanup must be retried.",
        lease: this.currentLease(),
      };
    if (
      options.keepSelection &&
      (options.keepSelection.detached !== Boolean(options.preserveIdentity) ||
        !this.lease ||
        this.pendingSelection)
    )
      return {
        ok: false,
        cleanupFailed: true,
        reason: "No current owned lease matches the policy confirmation.",
        lease: this.currentLease(),
      };
    if (this.pendingSelection) {
      try {
        const identity = this.pendingSelection.identity;
        const recovered = this.captureSelection();
        // The failed selection never reached the identity append boundary.
        if (recovered)
          this.lease = { ...recovered, expectedIdentity: identity };
        this.pendingSelection = undefined;
      } catch {
        return {
          ok: false,
          cleanupFailed: true,
          reason:
            "Profile state is still unknown; cleanup cannot be confirmed.",
          lease: this.currentLease(),
        };
      }
    }
    if (!this.lease) return { ok: true, lease: undefined, policy: undefined };
    this.busy = true;
    try {
      if (options.keepSelection) {
        const policy = this.keepSelection(
          this.lease,
          options.keepSelection,
          Boolean(options.preserveIdentity),
        );
        return { ok: true, lease: undefined, policy, keptPolicy: true };
      }
      let preserveIdentity = options.preserveIdentity;
      if (!preserveIdentity && options.preserveReplacedIdentity) {
        this.current(this.lease.owner);
        preserveIdentity =
          this.ports.readIdentity() !== this.lease.expectedIdentity;
      }
      // Identity and policy can be replaced independently. restore still
      // requires an exact policy generation before changing the profile.
      await this.restore(this.lease, preserveIdentity);
      return { ok: true, lease: undefined, policy: undefined };
    } catch (error) {
      return {
        ok: false,
        cleanupFailed: true,
        reason: error instanceof Error ? error.message : "Mode cleanup failed.",
        lease: this.currentLease(),
      };
    } finally {
      this.busy = false;
    }
  }
}
