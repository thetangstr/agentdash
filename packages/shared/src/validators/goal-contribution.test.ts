import { describe, expect, it } from "vitest";
import { createIssueSchema, updateIssueSchema } from "./issue.js";

describe("explicit issue goal contribution", () => {
  const contribution = { mode: "linked", rationale: "Increase activated accounts" };
  const goalId = "11111111-1111-4111-8111-111111111111";
  it("retains explicit rationale on create and patch", () => {
    expect(createIssueSchema.parse({ title: "Improve onboarding", goalId, goalContribution: contribution })).toHaveProperty("goalContribution", contribution);
    expect(updateIssueSchema.parse({ goalContribution: contribution })).toHaveProperty("goalContribution", contribution);
  });
  it("refuses empty explanations and invented modes", () => {
    for (const goalContribution of [{ mode: "unlinked", rationale: " " }, { mode: "legacy", rationale: "Claimed legacy" }]) {
      expect(createIssueSchema.safeParse({ title: "Task", goalContribution }).success).toBe(false);
    }
  });
  it("preserves omitted contracts for old clients", () => {
    expect(createIssueSchema.parse({ title: "Old client" })).not.toHaveProperty("goalContribution");
  });
});
