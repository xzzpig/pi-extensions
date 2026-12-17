import { asRecord } from "./goal-record.ts";

/** A host extension can rewrite the newest user message. Cache the preceding
 * assistant boundary too, without touching thinking or the order of tools. */
export function protectHistoryPrefix(root: Record<string, unknown>, messages: unknown[], index: number, control: unknown): void {
  if (asRecord(messages[index])?.role !== "user") return;
  const previous = asRecord(messages[index - 1]);
  if (previous?.role !== "assistant" || !Array.isArray(previous.content)) return;
  const anchor = asRecord(previous.content.at(-1));
  if (!anchor || anchor.cache_control || (anchor.type !== "text" && anchor.type !== "tool_use")) return;
  const marker = asRecord(control);
  if (marker?.type !== "ephemeral") return;
  let count = 0;
  for (const blocks of [[root], root.tools, root.system, ...messages.map(message => asRecord(message)?.content)]) {
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      const existing = asRecord(asRecord(block)?.cache_control);
      if (existing && (++count >= 4 || existing.ttl !== marker.ttl)) return;
    }
  }
  anchor.cache_control = { ...marker };
}
