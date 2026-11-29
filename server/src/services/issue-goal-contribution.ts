// AgentDash: one task-to-goal projection; review and business measurements keep their existing authority.
import { createHash } from "node:crypto";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { activityLog, documentRevisions, documents, goals, heartbeatRuns, issueDocuments, issues, issueWorkProducts, projects, type Db } from "@paperclipai/db";
import { definitionOfDoneSchema, issueGoalContributionSchema, type GoalContributionRollup, type IssueGoalContributionContext } from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { agentAccountabilityService } from "./agent-accountability.js";
import { getDefaultCompanyGoal } from "./goals.js";
import { resolveIssueGoalId } from "./issue-goal-fallback.js";
import { isSyntheticUser } from "./evaluation/scoring/independence.js";

type GoalNode = { id: string; companyId: string; parentId: string | null; title: string; level: string; status: string; metricDefinition?: Record<string, unknown> | null };
type Evidence = IssueGoalContributionContext["completion"]["evidence"][number];
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

export function contributionGoalPath(companyId: string, goalId: string | null, rows: GoalNode[]) {
  const byId = new Map(rows.filter(g => g.companyId === companyId).map(g => [g.id, g]));
  const visited = new Set<string>();
  const path: GoalNode[] = [];
  let cursor = goalId;
  while (cursor) {
    const g = byId.get(cursor);
    if (!g || visited.has(cursor)) return { complete: false, path: [] as GoalNode[] };
    visited.add(cursor); path.push(g); cursor = g.parentId;
  }
  return { complete: !goalId || path.at(-1)?.level === "company", path };
}

export async function assertContributionGoalPath(db: Pick<Db, "select">, companyId: string, goalId: string) {
  const rows = await db.select().from(goals).where(eq(goals.companyId, companyId));
  if (!contributionGoalPath(companyId, goalId, rows).complete) throw unprocessable("Goal ancestry is incomplete or cyclic");
}

/** Only the independently accepted current document revision is completion evidence. */
export function independentDocumentCompletion(input: {
  issueStatus: string; criteriaPresent: boolean; criteriaDigest: string | null;
  authorUserIds: string[]; authorAgentIds: string[]; accountability?: ReadonlyMap<string, string | null>;
  document: { latestRevisionId: string | null; latestRevisionNumber: number };
  product: { id: string; status: string; metadata: unknown };
}): Evidence | null {
  const a = record(record(input.product.metadata).acceptance);
  const reviewer = typeof a.acceptedByUserId === "string" ? a.acceptedByUserId : null;
  if (!input.criteriaDigest || a.criteriaDigest !== input.criteriaDigest) return null;
  if (input.issueStatus !== "done" || !input.criteriaPresent || input.product.status !== "approved" || isSyntheticUser(reviewer)) return null;
  if (!input.document.latestRevisionId || a.acceptedRevisionId !== input.document.latestRevisionId || a.acceptedRevisionNumber !== input.document.latestRevisionNumber) return null;
  if (typeof a.acceptedAt !== "string" || !Number.isFinite(Date.parse(a.acceptedAt))) return null;
  if (!input.authorUserIds.length && !input.authorAgentIds.length) return null;
  if (input.authorUserIds.includes(reviewer!)) return null;
  // Accountability is disclosed separately from actual artifact authorship.
  for (const agentId of input.authorAgentIds) {
    if (!input.accountability?.has(agentId)) return null;
  }
  return { workProductId: input.product.id, documentKey: typeof record(input.product.metadata).documentKey === "string" ? record(input.product.metadata).documentKey as string : "", humanJudgment: true, sharedAccountability: input.authorAgentIds.some(id => input.accountability?.get(id) === reviewer), revisionId: input.document.latestRevisionId, revisionNumber: input.document.latestRevisionNumber, reviewerUserId: reviewer!, acceptedAt: a.acceptedAt };
}

export function rollupGoalContributions(companyId: string, goalId: string, goalRows: GoalNode[], tasks: Array<{ id: string; goalId: string | null; legacy: boolean; verified: boolean }>): GoalContributionRollup {
  const target = goalRows.find(g => g.id === goalId && g.companyId === companyId);
  if (!target) throw notFound("Goal not found");
  const unique = new Map(tasks.map(t => [t.id, t]));
  const linked = [...unique.values()].filter(t => {
    const chain = contributionGoalPath(companyId, t.goalId, goalRows);
    return chain.complete && chain.path.some(g => g.id === goalId);
  });
  return { goalId, linkedTasks: linked.length, verifiedContributions: linked.filter(t => !t.legacy && t.verified).length,
    legacyTasks: linked.filter(t => t.legacy).length, unknownCompletion: linked.filter(t => t.legacy || !t.verified).length,
    businessOutcome: { status: target.status, metricDefinition: target.metricDefinition ?? null },
    note: "Unique visible tasks with explicit rationale and independent current document acceptance. Task contribution is separate from measured customer or business outcomes." };
}

export function goalContributionCriteriaDigest(dod: unknown): string | null {
  const parsed = definitionOfDoneSchema.safeParse(dod);
  return parsed.success ? createHash("sha256").update(JSON.stringify(parsed.data), "utf8").digest("hex") : null;
}

export function issueGoalContributionService(db: Db) {
  async function context(companyId: string, issue: typeof issues.$inferSelect, goalRows: GoalNode[], projectGoalId: string | null, defaultGoalId: string | null): Promise<IssueGoalContributionContext> {
    const parsed = issueGoalContributionSchema.safeParse(issue.goalContribution);
    const intent = parsed.success ? parsed.data : null;
    const goalId = resolveIssueGoalId({ projectId: issue.projectId, goalId: issue.goalId, projectGoalId, defaultGoalId, goalContribution: intent });
    const chain = contributionGoalPath(companyId, goalId, goalRows);
    const dod = definitionOfDoneSchema.safeParse(issue.definitionOfDone);
    const criteria = dod.success ? dod.data.criteria : [];
    const criteriaDigest = goalContributionCriteriaDigest(issue.definitionOfDone);
    const [products, docRows, revisions, runs, audit] = await Promise.all([
      db.select().from(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, companyId), eq(issueWorkProducts.issueId, issue.id))),
      db.select({ key: issueDocuments.key, doc: documents }).from(issueDocuments).innerJoin(documents, eq(documents.id, issueDocuments.documentId))
        .where(and(eq(issueDocuments.companyId, companyId), eq(documents.companyId, companyId), eq(issueDocuments.issueId, issue.id))),
      db.select({ id: documentRevisions.id, revisionNumber: documentRevisions.revisionNumber, body: documentRevisions.body, agentId: documentRevisions.createdByAgentId, userId: documentRevisions.createdByUserId, documentId: documentRevisions.documentId }).from(documentRevisions)
        .innerJoin(issueDocuments, eq(issueDocuments.documentId, documentRevisions.documentId))
        .where(and(eq(documentRevisions.companyId, companyId), eq(issueDocuments.companyId, companyId), eq(issueDocuments.issueId, issue.id))),
      db.select({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, db.select({ id: issueWorkProducts.createdByRunId }).from(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, companyId), eq(issueWorkProducts.issueId, issue.id)))))),
      db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id), inArray(activityLog.action, ["issue.work_product_updated", "dod_set", "issue.updated", "issue.assistant_reviewed"]))),
    ]);
    const allAuthorAgentIds = [...new Set([...revisions.map(r => r.agentId), ...runs.map(r => r.agentId)].filter((id): id is string => !!id))];

    const accountable = await agentAccountabilityService(db).resolveForAgents(companyId, allAuthorAgentIds);
    const accountability = new Map([...accountable].map(([id, value]) => [id, value.userId]));
    const latestCriteria = Math.max(0, ...audit.filter(a => a.action === "dod_set" || (a.action === "issue.updated" && record(record(a.details)._previous).status === "done" && record(a.details).status !== "done")).map(a => a.createdAt.getTime()));
    const evidence: Evidence[] = [];
    for (const product of products) {
      const meta = record(product.metadata);
      const doc = docRows.find(d => d.key === meta.documentKey)?.doc;
      if (!doc) continue;
      const head = revisions.find(r => r.documentId === doc.id && r.id === doc.latestRevisionId && r.revisionNumber === doc.latestRevisionNumber && r.body === doc.latestBody);
      if (!head || (!head.userId && !head.agentId)) continue;
      const authorUserIds = head.userId ? [head.userId] : [];
      const authorAgentIds = head.agentId ? [head.agentId] : [];
      const proof = independentDocumentCompletion({ issueStatus: issue.status, criteriaPresent: criteria.length > 0, criteriaDigest, authorUserIds, authorAgentIds, accountability, document: doc, product });
      if (!proof || Date.parse(proof.acceptedAt) < latestCriteria) continue;
      // Metadata and status alone can be author-written. Require the existing server acceptance audit.
      const trusted = audit.some(a => a.action === "issue.work_product_updated" && a.origin === "server" && a.actorType === "user" && a.actorId === proof.reviewerUserId
        && record(a.details).reason === "issue_accepted" && record(a.details).workProductId === product.id && record(a.details).acceptedRevisionNumber === proof.revisionNumber && record(a.details).criteriaDigest === criteriaDigest
        && a.createdAt.getTime() >= latestCriteria);
      if (trusted && !evidence.some(e => e.revisionId === proof.revisionId)) evidence.push(proof);
    }
    // PR1 adds this audit JSON to existing activity; absent legacy events remain unknown.
    const completed = record(issue.executionState).completedStageIds;
    const currentStages = record(issue.executionPolicy).stages;
    for (const event of audit) {
      const review = record(record(event.details).review);
      if (issue.status !== "done" || !criteriaDigest || event.action !== "issue.assistant_reviewed" || event.origin !== "server" || event.createdAt.getTime() < latestCriteria) continue;
      if (review.companyId !== companyId || review.issueId !== issue.id || review.outcome !== "accept" || review.independent !== true || review.criteriaDigest !== criteriaDigest) continue;
      if (!Array.isArray(completed) || !completed.includes(review.stageId) || !Array.isArray(currentStages) || !currentStages.some(s => record(s).id === review.stageId && record(s).type === "review")) continue;
      if (audit.some(later => later.action === "issue.assistant_reviewed" && later.createdAt > event.createdAt && record(record(later.details).review).stageId === review.stageId)) continue;
      const principal = record(review.assistantPrincipal);
      const delegator = typeof review.delegatorUserId === "string" ? review.delegatorUserId : null;
      if (principal.kind !== "bridge_endpoint" || typeof principal.id !== "string" || !delegator || isSyntheticUser(delegator) || !Array.isArray(review.documents) || !review.documents.length) continue;
      // The review covers the submitted set, not a subset that was pinned before
      // another artifact arrived. Unsupported or unbound submissions stay unknown.
      const submitted = products.filter(p => ["ready_for_review", "approved", "changes_requested"].includes(p.status));
      if (!Array.isArray(review.workProductIds) || JSON.stringify([...new Set(review.workProductIds)].sort()) !== JSON.stringify(submitted.map(p => p.id).sort())) continue;
      if (!submitted.length || submitted.some(p => p.type !== "document" || typeof record(p.metadata).documentKey !== "string"
        || !(review.documents as unknown[]).some(d => record(d).documentKey === record(p.metadata).documentKey))) continue;
      const proofs: Evidence[] = [];
      for (const snapshot of review.documents) {
        const pinned = record(snapshot);
        const doc = docRows.find(d => d.doc.id === pinned.documentId && d.key === pinned.documentKey)?.doc;
        if (!doc || pinned.revisionId !== doc.latestRevisionId || pinned.revisionNumber !== doc.latestRevisionNumber || pinned.sha256 !== createHash("sha256").update(doc.latestBody, "utf8").digest("hex")) { proofs.length = 0; break; }
        const authors = revisions.filter(r => r.documentId === doc.id && r.id === doc.latestRevisionId && r.revisionNumber === doc.latestRevisionNumber && r.body === doc.latestBody);
        const creator = record(pinned.revisionCreator);
        if (creator.agentId !== doc.updatedByAgentId || creator.userId !== doc.updatedByUserId) { proofs.length = 0; break; }
        if (!authors.length || authors.some(a => (!a.agentId && !a.userId) || a.userId === delegator || (a.agentId && !accountability.has(a.agentId)))) { proofs.length = 0; break; }
        proofs.push({
          workProductId: products.find(p => record(p.metadata).documentKey === pinned.documentKey)?.id ?? null,
          documentKey: pinned.documentKey as string,
          revisionId: doc.latestRevisionId!,
          revisionNumber: doc.latestRevisionNumber,
          reviewerUserId: null,
          acceptedAt: event.createdAt.toISOString(),
          reviewerPrincipal: { kind: "bridge_endpoint", id: principal.id },
          delegatorUserId: delegator,
          humanJudgment: false,
          sharedAccountability: authors.some(a => !!a.agentId && accountability.get(a.agentId) === delegator),
        });
      }
      for (const proof of proofs) if (!evidence.some(e => e.revisionId === proof.revisionId)) evidence.push(proof);
    }
    const verified = evidence.length > 0;
    return { intent, linkage: intent?.mode ?? "legacy", goalPath: chain.path.map(g => ({ id: g.id, title: g.title, level: g.level })), ancestryComplete: chain.complete, criteria,
      completion: { state: verified ? "verified" : "unknown", evidence, reason: verified ? "Independent acceptance covers a current document revision and declared criteria." : "No independently accepted current document evidence for an explicitly linked contribution; legacy, missing or self-authored evidence remains unknown." } };
  }
  async function forIssue(companyId: string, issueId: string) {
    const [issue] = await db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
    if (!issue) throw notFound("Issue not found");
    const [goalRows, project, root] = await Promise.all([
      db.select().from(goals).where(eq(goals.companyId, companyId)),
      issue.projectId ? db.select().from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, issue.projectId))).then(r => r[0]) : null,
      getDefaultCompanyGoal(db, companyId),
    ]);
    return context(companyId, issue, goalRows, project?.goalId ?? null, root?.id ?? null);
  }
  async function forGoal(companyId: string, goalId: string, visibleWhere?: SQL) {
    const [goalRows, rows, root] = await Promise.all([
      db.select().from(goals).where(eq(goals.companyId, companyId)),
      db.select({ issue: issues, projectGoalId: projects.goalId }).from(issues).leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, companyId))).where(and(eq(issues.companyId, companyId), visibleWhere)),
      getDefaultCompanyGoal(db, companyId),
    ]);
    if (!goalRows.some(g => g.id === goalId)) throw notFound("Goal not found");
    const tasks: Array<{ id: string; goalId: string | null; legacy: boolean; verified: boolean }> = [];
    for (const { issue, projectGoalId } of rows) {
      if (issue.goalContribution?.mode === "unlinked") continue;
      const effective = issue.goalId ?? projectGoalId ?? (!issue.projectId ? root?.id ?? null : null);
      const chain = contributionGoalPath(companyId, effective, goalRows);
      if (!chain.complete || !chain.path.some(g => g.id === goalId)) continue;
      const explicit = issueGoalContributionSchema.safeParse(issue.goalContribution);
      const c = explicit.success && explicit.data.mode === "linked" && issue.status === "done" ? await context(companyId, issue, goalRows, projectGoalId, root?.id ?? null) : null;
      tasks.push({ id: issue.id, goalId: effective, legacy: !explicit.success, verified: c?.completion.state === "verified" });
    }
    return rollupGoalContributions(companyId, goalId, goalRows, tasks);
  }
  return { forIssue, forGoal };
}
