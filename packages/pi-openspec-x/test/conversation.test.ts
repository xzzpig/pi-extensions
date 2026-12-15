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
