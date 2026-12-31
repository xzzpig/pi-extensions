import { withPlanMessage } from "../src/plan-message.ts";
import { test, expect } from "vitest";
import { captureConversation } from "../src/conversation.ts";
test("只查询送审分支公开问答，允许向前查证", () => {
  const branch = [
    {
      type: "message",
      id: "a",
      message: { role: "user", content: "之前的话" },
    },
    {
      type: "custom_message",
      id: "b",
      customType: "pi-openspec-x/explore-input",
      content: "本次需求",
    },
    {
      type: "message",
      id: "c",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden" },
          {
            type: "toolCall",
            name: "ask_user",
            arguments: { questions: ["选项 C"] },
          },
        ],
      },
    },
    {
      type: "message",
      id: "d",
      message: {
        role: "toolResult",
        toolName: "ask_user",
        content: [{ type: "text", text: "选C，补充说明" }],
      },
    },
    {
      type: "message",
      id: "e",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: "hidden" }],
      },
    },
  ];
  const query = captureConversation(
    branch as Parameters<typeof captureConversation>[0],
  );
  branch.push({
    type: "message",
    id: "f",
    message: { role: "user", content: "hidden" },
  });
  expect(query({ query: "之前" })).not.toContain("之前的话");
  expect(query({ query: "之前", earlier: true })).toContain("之前的话");
  const result = query({ around: "d" });
  expect(result).toContain("选项 C");
  expect(result).toContain("补充说明");
  expect(result).not.toContain("hidden");
});

const start =
  "[OPSX PLAN START token]\nPrepare the OpenSpec plan for change-a using the applied planning instructions.";
const supplement =
  "[OPSX PLAN SUPPLEMENT token]\nSupplement the plan for change-a only after this request receives its committed planning instructions.";
const create =
  "Start formal OpenSpec planning from this conversation. Use Sandbox-managed Bash for investigation only.";
test.each([
  ["ordinary", start],
  ["replan", start],
  ["plan-create-start", create],
  ["delegation-start", start],
  ["delegation-start", supplement],
  [
    "delegation-start",
    "[OPSX PLAN SUPPLEMENT token]\nSupplement the plan for change-a using the instructions attached to this request.",
  ],
])("projects only user text from %s %s", (kind, template) => {
  const text = "不支持离线\n\n用户补充：\n--agent  原文";
  const content = withPlanMessage(template, text);
  const row =
    kind === "ordinary" || kind === "replan"
      ? {
          type: "message",
          message: { role: "user", content: [{ type: "text", text: content }] },
        }
      : {
          type: "custom_message",
          customType: `pi-openspec-x/${kind}`,
          content,
        };
  const query = captureConversation([{ ...row, id: "note" }] as Parameters<
    typeof captureConversation
  >[0]);
  for (const options of [{ query: "离线" }, { around: "note" }])
    expect(query(options)).toBe(`[note] user: ${text}`);
});
test("planning boundaries exclude templates and unrelated custom messages", () => {
  const query = captureConversation([
    {
      type: "message",
      id: "old",
      message: { role: "user", content: withPlanMessage(start, "old note") },
    },
    { type: "message", id: "new", message: { role: "user", content: start } },
    {
      type: "custom_message",
      id: "hidden",
      customType: "other",
      content: withPlanMessage(create, "hidden"),
    },
    {
      type: "custom_message",
      id: "none",
      customType: "pi-openspec-x/delegation-start",
      content: supplement,
    },
  ] as Parameters<typeof captureConversation>[0]);
  expect(query({ query: "old" })).not.toContain("old note");
  expect(query({ query: "old", earlier: true })).toBe("[old] user: old note");
  expect(query({ around: "old" })).toBe("[old] user: old note");
});
