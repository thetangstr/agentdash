import { useQuery } from "@tanstack/react-query";
import type { IssueGoalContributionContext } from "@paperclipai/shared";
import { api } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { Link } from "../lib/router";

export function GoalContributionView({ context }: { context: IssueGoalContributionContext }) {
  return <section aria-label="Task contribution" className="rounded-md border border-border p-4 space-y-3">
    <h3 className="text-sm font-semibold">How this task contributes</h3>
    <p className="text-sm">{context.intent?.rationale ?? "This task predates explicit contribution tracking, or was created by an older client. Its contribution has not been stated."}</p>
    {context.linkage === "unlinked" ? <p className="text-sm text-muted-foreground">Deliberately unlinked work</p> : <nav aria-label="Task to company vision" className="text-sm flex flex-wrap gap-1">
      <span>Task</span>{context.goalPath.map(goal => <span key={goal.id}> → <Link to={`/goals/${goal.id}`} className="underline">{goal.title}</Link>{goal.level === "company" ? " (company vision)" : ""}</span>)}
    </nav>}
    {!context.ancestryComplete && <p className="text-sm text-amber-700">The goal ancestry is incomplete. Its contribution cannot be rolled up.</p>}
    <div><h4 className="text-sm font-medium">Acceptance criteria</h4>{context.criteria.length ? <ul className="list-disc pl-5 text-sm">{context.criteria.map(c => <li key={c.id}>{c.text}</li>)}</ul> : <p className="text-sm text-muted-foreground">No criteria recorded.</p>}</div>
    <div><h4 className="text-sm font-medium">Verified completion evidence: {context.completion.state}</h4><p className="text-sm text-muted-foreground">{context.completion.reason}</p>
      {context.completion.evidence.map(e => <p className="text-sm" key={e.revisionId}>{e.documentKey || "Document"}, revision {e.revisionNumber} — {e.humanJudgment === false ? "independently reviewed by a delegated assistant" : "independently accepted by a person"}. <span className="text-muted-foreground">{e.revisionId}</span>{e.sharedAccountability && <span className="block text-muted-foreground">Shared accountable owner; artifact author and reviewer are distinct.</span>}</p>)}
    </div>
    <p className="text-xs text-muted-foreground">Verified task contribution is separate from measured customer and business outcomes.</p>
  </section>;
}

export function TaskGoalContribution({ issueId, updatedAt }: { issueId: string; updatedAt: Date | string }) {
  const { data, error, isLoading } = useQuery({ queryKey: [...queryKeys.issues.detail(issueId), "goal-contribution", String(updatedAt)], queryFn: () => api.get<IssueGoalContributionContext>(`/issues/${issueId}/goal-contribution`) });
  if (error) return <p role="alert" className="text-sm text-destructive">Task contribution could not be loaded.</p>;
  if (isLoading || !data) return <p className="text-sm text-muted-foreground">Loading task contribution…</p>;
  return <GoalContributionView context={data} />;
}
