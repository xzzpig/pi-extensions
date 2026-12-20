import { expect, it } from "vitest";
import {
  completeFlowCommand,
  FLOW_SUBCOMMANDS,
} from "../src/flow-command-completion.ts";

const names = ["explore", "plan", "implement", "status", "resume", "cancel"];
const items = names.map((name) => ({ value: name, label: name }));

it("only exposes the six fixed subcommands and does not retain returned objects", () => {
  expect(FLOW_SUBCOMMANDS).toEqual(names);
  expect(completeFlowCommand("")).toEqual(items);
  expect(completeFlowCommand("   ")).toEqual(items);
  const first = completeFlowCommand("")!;
  first.reverse();
  expect(completeFlowCommand("")).toEqual(items);
});
it.each(["imp", "  imp"])(
  "completes %s to the exact replacement value and label",
  (prefix) => {
    expect(completeFlowCommand(prefix)).toEqual([
      { value: "implement", label: "implement" },
    ]);
  },
);
it.each(["zz", "implement ", "r status", "accept\t", "--", "OPSX"])(
  "does not complete %s",
  (prefix) => {
    expect(completeFlowCommand(prefix)).toBeNull();
  },
);

const agent = { label: "--agent", description: "委托实现" };
const direct = { label: "--direct", description: "在当前会话直接实现" };
const separator = { label: "--", description: "附加规划消息" };
const planning = { label: "--agent", description: "规划委托编排" };
it.each([
  [
    "plan -",
    [
      { ...planning, value: "plan --agent" },
      { ...separator, value: "plan --" },
    ],
  ],
  ["plan --", [{ ...planning, value: "plan --agent" }]],
  ["plan --a", [{ ...planning, value: "plan --agent" }]],
  [
    "implement -",
    [
      { ...agent, value: "implement --agent" },
      { ...direct, value: "implement --direct" },
    ],
  ],
  [
    "implement --",
    [
      { ...agent, value: "implement --agent" },
      { ...direct, value: "implement --direct" },
    ],
  ],
  ["implement --a", [{ ...agent, value: "implement --agent" }]],
  ["implement --d", [{ ...direct, value: "implement --direct" }]],
  [
    "  implement\tchange-a  --d",
    [{ ...direct, value: "  implement\tchange-a  --direct" }],
  ],
  [
    "plan change-a -",
    [
      { ...planning, value: "plan change-a --agent" },
      { ...separator, value: "plan change-a --" },
    ],
  ],
])("completes mode %j", (prefix, expected) => {
  expect(completeFlowCommand(prefix as string)).toEqual(expected);
});
it.each([
  "plan ",
  "plan change-a",
  "plan --agent",
  "plan -- -",
  "plan change-a -- --a",
  "plan --agent --agent -",
  "plan a b -",
  "plan -- note\n-",
  "implement --direct --",
  "implement --agent change-a -",
  "implement change-a --direct --",
  "implement --unknown -",
  "implement a b -",
  "plan ../x -",
  "plan --d",
  "implement --z",
  "status -",
  "resume --",
  "cancel -",
  "explore -",
  "implement  --agent",
])("does not offer mode for %j", (prefix) => {
  expect(completeFlowCommand(prefix)).toBeNull();
});

it.each([
  "plan --agent ",
  "  plan\tchange-a --agent  ",
  "plan --agent change-a ",
])("only offers separator for %s", (prefix) => {
  expect(completeFlowCommand(prefix + "-")).toEqual([
    { ...separator, value: prefix + "--" },
  ]);
});
