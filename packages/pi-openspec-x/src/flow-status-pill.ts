import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
import { OPSX_LIFECYCLE_CHANNEL } from "./lifecycle.ts";
import {
  formatProjectFlowStatus,
  type createProjectFlowSnapshot,
  type ProjectFlowSnapshot,
} from "./project-flow-status.ts";

const STATUS_KEY = "opsx";
const FOCUS_CHANGED_EVENT = "pi-goal:focus-changed:v1";
const PILL_API = Symbol.for("pi-starline.pill-api.v1");

// Use only the optional Starline bridge; pass its anchor back unchanged.
type PillAction = (input: {
  ctx: ExtensionContext;
  pill?: unknown;
}) => Promise<void>;
interface StarlineBridge {
  version: 1;
  register(key: string, action: PillAction): () => void;
  showBubble(
    ctx: ExtensionContext,
    content: { title: string; body: string[]; hint: string },
    pill?: unknown,
  ): { close(): void } | undefined;
}

function starlineBridge(): StarlineBridge | undefined {
  const api = (globalThis as Record<symbol, unknown>)[PILL_API];
  if (!api || typeof api !== "object") return;
  const bridge = api as Partial<StarlineBridge>;
  if (
    bridge.version === 1 &&
    typeof bridge.register === "function" &&
    typeof bridge.showBubble === "function"
  )
    return bridge as StarlineBridge;
}

function clean(text: string) {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

const pillPhases: Record<ProjectFlowSnapshot["phase"], string> = {
  planning: "plan",
  implementing: "impl",
  bound: "bound",
  "not active in this session": "inactive",
};

function pillText(snapshot: ProjectFlowSnapshot, reviewing: boolean) {
  const change =
    snapshot.changeId.length > 40
      ? `${snapshot.changeId.slice(0, 39)}…`
      : snapshot.changeId;
  // Put the phase before the ID so Starline's right truncation preserves it.
  const phase = reviewing ? "review" : pillPhases[snapshot.phase];
  return `OPSX · ${phase} · ${clean(change)}`;
}

function reviewInProgress(snapshot: ProjectFlowSnapshot, token?: string) {
  return (
    token !== undefined &&
    snapshot.phase === "planning" &&
    snapshot.activityToken === token
  );
}

function isFocusNotice(data: unknown, sessionId: string) {
  return (
    !!data &&
    typeof data === "object" &&
    "version" in data &&
    data.version === 1 &&
    "sessionId" in data &&
    data.sessionId === sessionId
  );
}

function attachPill(
  bridge: StarlineBridge,
  ctx: ExtensionContext,
  read: ReturnType<typeof createProjectFlowSnapshot>,
) {
  const sessionId = ctx.sessionManager.getSessionId();
  let generation = 0;
  let openRequest = 0;
  let review: { token: string } | undefined;
  let bubble: { close(): void } | undefined;
  let closed = false;

  function closeDetails() {
    openRequest++;
    const current = bubble;
    bubble = undefined;
    try {
      current?.close();
    } catch {
      // The optional display must not change review or lifecycle outcomes.
    }
  }

  async function readCurrent(view: ExtensionContext, revision: number) {
    if (closed || view.sessionManager.getSessionId() !== sessionId) return;
    const prefix = view.sessionManager.getBranch().map(({ id }) => id);
    const snapshot = await read(view);
    if (
      closed ||
      revision !== generation ||
      view.sessionManager.getSessionId() !== sessionId
    )
      return;
    // A tool result may append to the same branch as the review ends.
    const branch = view.sessionManager.getBranch();
    if (!prefix.every((id, index) => branch[index]?.id === id)) return;
    return snapshot;
  }

  async function refresh() {
    const revision = ++generation;
    // Goal-X sends focus invalidation while the native operation is committing.
    await Promise.resolve();
    if (closed || revision !== generation) return;
    const snapshot = await readCurrent(ctx, revision).catch(() => undefined);
    if (closed || revision !== generation) return;
    if (!snapshot) closeDetails();
    ctx.ui.setStatus(
      STATUS_KEY,
      snapshot
        ? pillText(snapshot, reviewInProgress(snapshot, review?.token))
        : undefined,
    );
  }

  const unregister = bridge.register(
    STATUS_KEY,
    async ({ ctx: view, pill }) => {
      const request = ++openRequest;
      const revision = generation;
      const snapshot = await readCurrent(view, revision).catch(() => undefined);
      if (
        closed ||
        request !== openRequest ||
        revision !== generation ||
        !snapshot
      )
        return;
      const reviewing = reviewInProgress(snapshot, review?.token);
      bubble = bridge.showBubble(
        view,
        {
          title: "OpenSpec flow",
          body: [
            ...(reviewing ? ["Complete plan review in progress."] : []),
            clean(formatProjectFlowStatus(snapshot)),
          ],
          hint: "Esc to close",
        },
        pill,
      );
    },
  );

  return {
    sessionId,
    refresh,
    invalidate() {
      closeDetails();
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return refresh();
    },
    beginReview(token: string) {
      const marker = { token };
      review = marker;
      closeDetails();
      void refresh().catch(() => {});
      return () => {
        if (review !== marker) return;
        review = undefined;
        closeDetails();
        void refresh().catch(() => {});
      };
    },
    dispose() {
      closed = true;
      closeDetails();
      ctx.ui.setStatus(STATUS_KEY, undefined);
      unregister();
    },
  };
}

export function registerFlowStatusPill(
  pi: Pick<ExtensionAPI, "on" | "events">,
  read: ReturnType<typeof createProjectFlowSnapshot>,
) {
  let pill: ReturnType<typeof attachPill> | undefined;
  function dispose() {
    const current = pill;
    pill = undefined;
    current?.dispose();
  }
  pi.on("session_start", async (_event, ctx) => {
    dispose();
    const api = ctx.hasUI ? starlineBridge() : undefined;
    if (!api) return;
    pill = attachPill(api, ctx, read);
    await pill.refresh();
  });
  pi.on("session_shutdown", dispose);
  pi.on("session_tree", async (_event, ctx) => {
    if (pill?.sessionId === ctx.sessionManager.getSessionId())
      await pill?.invalidate();
  });
  pi.events.on(FOCUS_CHANGED_EVENT, (event) => {
    const current = pill;
    if (current && isFocusNotice(event, current.sessionId))
      void current.invalidate().catch(() => {});
  });
  pi.events.on(OPSX_LIFECYCLE_CHANNEL, () => {
    void pill?.invalidate().catch(() => {});
  });
  return (sessionId: string, token: string) =>
    pill?.sessionId === sessionId ? pill.beginReview(token) : undefined;
}
