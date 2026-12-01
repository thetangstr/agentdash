import { issueExecutionPolicySchema, type IssueExecutionPolicy } from "@paperclipai/shared";
import { afterEach, expect, it, vi } from "vitest";
import { buildExecutionPolicy } from "./issue-execution-policy";

afterEach(() => vi.unstubAllGlobals());

it("submits a valid reviewer update on HTTP and preserves IDs already assigned by the server", () => {
  vi.stubGlobal("crypto", {});
  const agentId = "c86e7b34-c760-4298-85d9-bd145d9fe2bf";
  const existingPolicy: IssueExecutionPolicy = {
    mode: "normal", commentRequired: true,
    stages: [{
      id: "bdaaca66-3c51-4dbe-86e5-f9c7a74a399f", type: "approval", approvalsNeeded: 1,
      participants: [{ id: "e072cd8a-898b-4ca5-9ff9-b62b5545fd00", type: "user", userId: "owner", agentId: null }],
    }],
  };
  const policy = buildExecutionPolicy({ existingPolicy, reviewerValues: [`agent:${agentId}`], approverValues: ["user:owner"] });
  const validated = issueExecutionPolicySchema.parse(policy);
  expect(validated.stages[0]).toEqual({
    type: "review", approvalsNeeded: 1, participants: [{ type: "agent", agentId, userId: null }],
  });
  expect(validated.stages[1]).toEqual(existingPolicy.stages[0]);
});

it("accepts the first reviewer on an issue with no execution policy", () => {
  vi.stubGlobal("crypto", {});
  const agentId = "c86e7b34-c760-4298-85d9-bd145d9fe2bf";
  const policy = buildExecutionPolicy({
    existingPolicy: null,
    reviewerValues: [`agent:${agentId}`],
    approverValues: [],
  });

  expect(issueExecutionPolicySchema.parse(policy).stages).toEqual([{
    type: "review",
    approvalsNeeded: 1,
    participants: [{ type: "agent", agentId, userId: null }],
  }]);
});
