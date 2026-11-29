import type { IssueGoalContribution } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

type MaybeId = string | null | undefined;
type Contribution = IssueGoalContribution | null | undefined;

function explicitGoal(contribution: Contribution, goalId: MaybeId): string | null | undefined {
  if (!contribution) return undefined;
  if (!contribution.rationale?.trim()) throw unprocessable("Explain why this task contributes, or why it is unlinked");
  if (contribution.mode === "unlinked") {
    if (goalId) throw unprocessable("Unlinked work cannot name a goal");
    return null;
  }
  if (contribution.mode !== "linked" || !goalId) throw unprocessable("Linked work requires a goal");
  return goalId;
}

export function resolveIssueGoalId(input: {
  projectId: MaybeId;
  goalId: MaybeId;
  projectGoalId?: MaybeId;
  defaultGoalId: MaybeId;
  goalContribution?: Contribution;
}): string | null {
  const explicit = explicitGoal(input.goalContribution, input.goalId);
  if (explicit !== undefined) return explicit;
  if (input.goalId) return input.goalId;
  if (input.projectId) return input.projectGoalId ?? null;
  return input.defaultGoalId ?? null;
}

export function resolveNextIssueGoalId(input: {
  currentProjectId: MaybeId;
  currentGoalId: MaybeId;
  currentProjectGoalId?: MaybeId;
  projectId?: MaybeId;
  goalId?: MaybeId;
  projectGoalId?: MaybeId;
  defaultGoalId: MaybeId;
  goalContribution?: Contribution;
  currentGoalContribution?: Contribution;
}): string | null {
  if (input.currentGoalContribution && input.goalContribution === null) throw unprocessable("Explicit contribution cannot be erased; choose linked or unlinked work");
  if (input.currentGoalContribution && input.goalContribution === undefined && input.goalId !== undefined && input.goalId !== input.currentGoalId) throw unprocessable("Changing a goal requires a fresh contribution rationale");
  const contribution = input.goalContribution ?? input.currentGoalContribution;
  const target = input.goalId === undefined ? input.currentGoalId : input.goalId;
  const explicit = explicitGoal(contribution, target);
  if (explicit !== undefined) return explicit;
  const projectId =
    input.projectId !== undefined ? input.projectId : input.currentProjectId;
  const projectGoalId =
    input.projectGoalId !== undefined
      ? input.projectGoalId
      : projectId
        ? input.currentProjectGoalId
        : null;

  const resolveFallbackGoalId = (targetProjectId: MaybeId, targetProjectGoalId: MaybeId) => {
    if (targetProjectId) return targetProjectGoalId ?? null;
    return input.defaultGoalId ?? null;
  };

  if (input.goalId !== undefined) {
    return input.goalId ?? resolveFallbackGoalId(projectId, projectGoalId);
  }

  const currentFallbackGoalId = resolveFallbackGoalId(
    input.currentProjectId,
    input.currentProjectGoalId,
  );
  const nextFallbackGoalId = resolveFallbackGoalId(projectId, projectGoalId);

  if (!input.currentGoalId) {
    return nextFallbackGoalId;
  }

  if (input.currentGoalId === currentFallbackGoalId) {
    return nextFallbackGoalId;
  }

  return input.currentGoalId;
}
