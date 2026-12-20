import { readPlanMessage } from "./plan-message.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
export const PREFIX = "opsx_query_conversation:";
export type Query = {
  query?: string;
  around?: string;
  before?: number;
  after?: number;
  earlier?: boolean;
};

/** Only public dialogue on the branch captured at submission, never raw session entries. */
export function captureConversation(
  branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>,
) {
  const rows: { id: string; role: string; text: string }[] = [];
  function addSupplement(id: string, content: string) {
    const text = readPlanMessage(content);
    if (text) rows.push({ id, role: "user", text });
  }
  let explore = -1,
    plan = 0;
  for (const entry of branch) {
    if (entry.type === "custom_message") {
      if (
        entry.customType === "pi-openspec-x/explore-input" &&
        typeof entry.content === "string"
      ) {
        explore = rows.length;
        rows.push({ id: entry.id, role: "user", text: entry.content });
      }
      if (entry.customType === "pi-openspec-x/plan-create-start") {
        plan = rows.length;
        if (
          typeof entry.content === "string" &&
          entry.content.startsWith(
            "Start formal OpenSpec planning from this conversation.",
          )
        )
          addSupplement(entry.id, entry.content);
      } else if (
        entry.customType === "pi-openspec-x/delegation-start" &&
        typeof entry.content === "string" &&
        /^\[OPSX PLAN (?:START|SUPPLEMENT) /u.test(entry.content)
      ) {
        addSupplement(entry.id, entry.content);
      }
      continue;
    }
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (
      m.role !== "assistant" &&
      m.role !== "user" &&
      !(m.role === "toolResult" && m.toolName === "ask_user")
    )
      continue;
    const body =
      typeof m.content === "string"
        ? m.content
        : m.content
            .map((b) =>
              b.type === "text"
                ? b.text
                : b.type === "toolCall" && b.name === "ask_user"
                  ? JSON.stringify(b.arguments)
                  : "",
            )
            .filter(Boolean)
            .join("\n");
    if (!body) continue;
    if (m.role === "user" && body.startsWith("[OPSX PLAN START ")) {
      plan = rows.length;
      addSupplement(entry.id, body);
      continue;
    }
    rows.push({
      id: entry.id,
      role: m.role === "toolResult" ? "ask_user" : m.role,
      text: body,
    });
  }
  return ({ query, around, before = 2, after = 2, earlier }: Query) => {
    const start = earlier ? 0 : explore >= 0 ? explore : plan;
    const index = rows.findIndex((r) => r.id === around);
    const selected = around
      ? index < 0
        ? []
        : rows.slice(
            Math.max(0, index - Math.max(0, before)),
            index + 1 + Math.max(0, after),
          )
      : rows
          .slice(start)
          .filter(
            (r) => query && r.text.toLowerCase().includes(query.toLowerCase()),
          );
    const output =
      selected
        .map(({ id, role, text }) => `[${id}] ${role}: ${text}`)
        .join("\n") || "未找到相关对话；不能据此推断用户授权。";
    return Buffer.from(output).subarray(0, 8100).toString("utf8");
  };
}
