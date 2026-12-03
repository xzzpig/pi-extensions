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
it.each([
  "zz",
  "implement ",
  "implement --",
  "r status",
  "accept\t",
  "--",
  "OPSX",
])("does not complete %s", (prefix) => {
  expect(completeFlowCommand(prefix)).toBeNull();
});
