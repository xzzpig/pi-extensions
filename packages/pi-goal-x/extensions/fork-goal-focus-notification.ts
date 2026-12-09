import type { EventBus } from "@earendil-works/pi-coding-agent";

export const GOAL_FOCUS_CHANGED_EVENT = "pi-goal:focus-changed:v1";

export function notifyGoalFocusChanged(
  events: EventBus,
  sessionId: string | null,
  before: string | null,
  after: string | null,
): void {
  if (!sessionId || before === after) return;
  try {
    events.emit(GOAL_FOCUS_CHANGED_EVENT, Object.freeze({ version: 1, sessionId }));
  } catch {
    // Observation cannot invalidate the native focus operation.
  }
}
