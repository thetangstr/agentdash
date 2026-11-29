import { describe, expect, it } from "vitest";
import { contributionGoalPath, independentDocumentCompletion, rollupGoalContributions } from "../services/issue-goal-contribution.js";

describe("goal contribution projections", () => {
  const goals = [
    { id: "root", title: "Company vision", companyId: "c", parentId: null, level: "company", status: "active", metricDefinition: { currentValue: 2, target: 10 } },
    { id: "child", title: "Activate accounts", companyId: "c", parentId: "root", level: "team", status: "active", metricDefinition: null },
  ];
  it("shows the selected subgoal through company vision", () => {
    expect(contributionGoalPath("c", "child", goals)).toEqual({ complete: true, path: [goals[1], goals[0]] });
  });
  it("fails closed on foreign or cyclic ancestry", () => {
    expect(contributionGoalPath("c", "child", [goals[1], { ...goals[0], companyId: "other" }]).complete).toBe(false);
    expect(contributionGoalPath("c", "child", [goals[0], { ...goals[1], parentId: "child" }]).complete).toBe(false);
  });
  const proof = {
    issueStatus: "done", criteriaPresent: true, criteriaDigest: "criteria-v1", authorUserIds: ["author"], authorAgentIds: [], accountability: new Map<string, string | null>(),
    document: { key: "output", latestRevisionId: "r2", latestRevisionNumber: 2 },
    product: { id: "p1", status: "approved", metadata: { acceptance: { criteriaDigest: "criteria-v1", acceptedByUserId: "reviewer", acceptedRevisionId: "r2", acceptedRevisionNumber: 2, acceptedAt: "2026-11-29T12:00:00Z" } } },
  };
  it("credits independent acceptance bound to the exact document head", () => {
    expect(independentDocumentCompletion(proof)?.revisionId).toBe("r2");
  });
  it("discloses shared accountability without equating an agent owner with the artifact author", () => {
    expect(independentDocumentCompletion({ ...proof, authorAgentIds: ["agent"], accountability: new Map([["agent", "reviewer"]]) })).toMatchObject({ sharedAccountability: true });
  });
  it("never credits stale, actual-author alias, synthetic, missing or incomplete evidence", () => {
    expect(independentDocumentCompletion({ ...proof, document: { ...proof.document, latestRevisionId: "r3" } })).toBeNull();
    expect(independentDocumentCompletion({ ...proof, authorUserIds: ["reviewer"] })).toBeNull();

    expect(independentDocumentCompletion({ ...proof, authorAgentIds: ["unknown"] })).toBeNull();
    expect(independentDocumentCompletion({ ...proof, criteriaPresent: false })).toBeNull();
    expect(independentDocumentCompletion({ ...proof, issueStatus: "in_review" })).toBeNull();
    expect(independentDocumentCompletion({ ...proof, product: { ...proof.product, metadata: { acceptance: { ...proof.product.metadata.acceptance, acceptedByUserId: "local-board" } } } })).toBeNull();
    expect(independentDocumentCompletion({ ...proof, product: { ...proof.product, metadata: {} } })).toBeNull();
  });
  it("counts an issue once across duplicate products and ancestor paths, keeping measured outcome intact", () => {
    const task = { id: "issue", goalId: "child", legacy: false, verified: true };
    expect(rollupGoalContributions("c", "root", goals, [task, task, { ...task, id: "legacy", legacy: true, verified: false }])).toMatchObject({ linkedTasks: 2, verifiedContributions: 1, legacyTasks: 1, businessOutcome: { metricDefinition: { currentValue: 2, target: 10 } } });
  });
});
