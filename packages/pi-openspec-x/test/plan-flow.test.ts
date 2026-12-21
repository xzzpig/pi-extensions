import { describe, expect, it } from "vitest";
import { renderPlanModeContract } from "../src/plan-flow.ts";

describe("renderPlanModeContract", () => {
  it("names the change and the append-only planner discipline", () => {
    const contract = renderPlanModeContract("add-pi-openspec-x");
    expect(contract).toContain("[OPSX PLAN MODE change=add-pi-openspec-x]");
    for (const phrase of [
      "openspec status --change add-pi-openspec-x --json",
      "applyRequires",
      "requires",
      "openspec instructions <artifact>",
      "resolvedOutputPath",
      "template",
      "context",
      "rules",
      "Re-read completed dependency",
      "after each artifact",
      "Exclude requirements.md",
    ])
      expect(contract).toContain(phrase);
    expect(contract).not.toMatch(/openspec new change|apply workflow/);
    expect(contract).toContain("opsx-planner sandbox profile");
    expect(contract).toContain("opsx_review_spec with kind=gap");
    expect(contract).toContain("kind=review");
    expect(contract).not.toMatch(
      /approval dialog|opsx_plan_(?:verdict|gap_analysis)/,
    );
    expect(contract).toContain("Do not implement code");
    expect(contract).toContain(
      "`/opsx:flow implement` cannot start without a confirmed independent `OKAY` for the current plan revision",
    );
    expect(contract).toContain(
      "Passing strict validation, an older revision's `OKAY`, or user consent is not a substitute",
    );
    expect(contract).toContain(
      "Even after `OKAY`, only the user explicitly starts implementation",
    );
  });
});
