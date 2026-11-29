import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { GoalContributionView } from "./TaskGoalContribution";
import type { IssueGoalContributionContext } from "@paperclipai/shared";

vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompany: { issuePrefix: "INT" } }) }));

describe("task contribution presentation", () => {
  const context: IssueGoalContributionContext = { intent: { mode: "linked", rationale: "Reduce onboarding friction" }, linkage: "linked", goalPath: [{ id: "g", title: "Company aim", level: "company" }], ancestryComplete: true, criteria: [{ id: "c1", text: "A real user can finish onboarding", done: true }], completion: { state: "unknown", reason: "No independent review", evidence: [] } };
  it("shows rationale, goal ancestry and criteria while keeping outcome claims separate", () => {
    const html = renderToStaticMarkup(<MemoryRouter><GoalContributionView context={context} /></MemoryRouter>);
    expect(html).toContain("Reduce onboarding friction"); expect(html).toContain("Company aim"); expect(html).toContain("company vision"); expect(html).toContain("A real user can finish onboarding"); expect(html).toContain("completion evidence: unknown"); expect(html).toContain("separate from measured customer");
  });
  it("labels legacy work and missing proof honestly", () => {
    const html = renderToStaticMarkup(<MemoryRouter><GoalContributionView context={{ ...context, intent: null, linkage: "legacy", goalPath: [] }} /></MemoryRouter>);
    expect(html).toContain("contribution has not been stated"); expect(html).not.toContain("completion evidence: verified");
  });
});
