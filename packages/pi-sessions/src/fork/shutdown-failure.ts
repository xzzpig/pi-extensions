import type {
  ExtensionContext,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";

import { redactRcloneText } from "./rclone/client.ts";

/** Deliver a sanitized deferred-archive failure to the stopped TUI or UI. */
export function reportShutdownFailure(
  ctx: ExtensionContext,
  event: SessionShutdownEvent,
  message: string,
  level: "warning" | "error",
  options: { stderrOnQuit?: boolean } = {},
): void {
  const sanitized = redactRcloneText(message);
  if (
    ctx.hasUI === false ||
    (options.stderrOnQuit && event.reason === "quit")
  ) {
    process.stderr.write(`${sanitized}\n`);
    return;
  }
  ctx.ui.notify(sanitized, level);
}
