// AgentDash: one task-to-goal projection; review and business measurements keep their existing authority.
import { createHash } from "node:crypto";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { activityLog, documentRevisions, documents, goals, issueDocuments, issues, issueWorkProducts, projects, type Db } from "@paperclipai/db";
import { definitionOfDoneSchema, issueGoalContributionSchema, type GoalContributionRollup, type IssueGoalContributionContext } from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { agentAccountabilityService } from "./agent-accountability.js";
import { getDefaultCompanyGoal } from "./goals.js";
import { resolveIssueGoalId } from "./issue-goal-fallback.js";
import { isSyntheticUser } from "./evaluation/scoring/independence.js";

type GoalNode = { id: string; companyId: string; parentId: string | null; title: string; level: string; status: string; metricDefinition?: Record<string, unknown> | null };
type Evidence = IssueGoalContributionContext["completion"]["evidence"][number];
type ContributionIssue = Pick<typeof issues.$inferSelect, "id" | "goalContribution" | "goalId" | "projectId" | "definitionOfDone" | "status" | "executionState" | "executionPolicy">;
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
  async function loadProof(companyId: string, issueIds: string[]) {
    const [products, heads, audit, boundaries] = await Promise.all([
      db.select().from(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, companyId), inArray(issueWorkProducts.issueId, issueIds), inArray(issueWorkProducts.status, ["ready_for_review", "approved", "changes_requested"]))),
      db.select({ issueId: issueDocuments.issueId, key: issueDocuments.key, doc: documents, revision: documentRevisions })
        .from(issueDocuments).innerJoin(documents, eq(documents.id, issueDocuments.documentId))
        .innerJoin(issueWorkProducts, and(eq(issueWorkProducts.companyId, companyId), eq(issueWorkProducts.issueId, issueDocuments.issueId),
          eq(issueWorkProducts.type, "document"), inArray(issueWorkProducts.status, ["ready_for_review", "approved", "changes_requested"]),
          sql`${issueWorkProducts.metadata} ->> 'documentKey' = ${issueDocuments.key}`))
        .leftJoin(documentRevisions, and(eq(documentRevisions.companyId, companyId), eq(documentRevisions.documentId, documents.id), eq(documentRevisions.id, documents.latestRevisionId)))
        .where(and(eq(issueDocuments.companyId, companyId), eq(documents.companyId, companyId), inArray(issueDocuments.issueId, issueIds))),
      db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), inArray(activityLog.entityId, issueIds), inArray(activityLog.action, ["issue.completion_accepted", "issue.assistant_reviewed"]))),
      db.select({ issueId: activityLog.entityId, at: sql<string>`extract(epoch from max(${activityLog.createdAt})) * 1000` }).from(activityLog)
        .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), inArray(activityLog.entityId, issueIds),
          or(eq(activityLog.action, "dod_set"), and(eq(activityLog.action, "issue.updated"),
            sql`${activityLog.details} -> '_previous' ->> 'status' = 'done'`,
            sql`${activityLog.details} ->> 'status' IS DISTINCT FROM 'done'`)))).groupBy(activityLog.entityId),
    ]);
    const docRows = [...new Map(heads.map(h => [h.issueId + "\u0000" + h.key, h])).values()];
    const revisions = docRows.flatMap(h => h.revision ? [{ issueId: h.issueId, id: h.revision.id, revisionNumber: h.revision.revisionNumber,
      body: h.revision.body, agentId: h.revision.createdByAgentId, userId: h.revision.createdByUserId, documentId: h.revision.documentId }] : []);
    const agents = [...new Set(revisions.map(r => r.agentId).filter((id): id is string => !!id))];
    const accountable = await agentAccountabilityService(db).resolveForAgents(companyId, agents);
    return { products, docRows, revisions, audit, accountability: new Map([...accountable].map(([id, value]) => [id, value.userId])),
      invalidatedAt: new Map(boundaries.map(b => [b.issueId, Number(b.at)])) };
  }
  type ProofData = Awaited<ReturnType<typeof loadProof>>;
  async function context(companyId: string, issue: ContributionIssue, goalRows: GoalNode[], projectGoalId: string | null, defaultGoalId: string | null, loaded?: ProofData): Promise<IssueGoalContributionContext> {
    const parsed = issueGoalContributionSchema.safeParse(issue.goalContribution);
    const intent = parsed.success ? parsed.data : null;
    const goalId = resolveIssueGoalId({ projectId: issue.projectId, goalId: issue.goalId, projectGoalId, defaultGoalId, goalContribution: intent });
    const chain = contributionGoalPath(companyId, goalId, goalRows);
    const dod = definitionOfDoneSchema.safeParse(issue.definitionOfDone);
    const criteria = dod.success ? dod.data.criteria : [];
    const criteriaDigest = goalContributionCriteriaDigest(issue.definitionOfDone);
    const proofData = loaded ?? await loadProof(companyId, [issue.id]);
    const products = proofData.products.filter(p => p.issueId === issue.id);
    const docRows = proofData.docRows.filter(d => d.issueId === issue.id);
    const revisions = proofData.revisions.filter(r => r.issueId === issue.id);
    const audit = proofData.audit.filter(a => a.entityId === issue.id);
    const accountability = proofData.accountability;
    const latestCriteria = proofData.invalidatedAt.get(issue.id) ?? 0;
    const evidence: Evidence[] = [];
    const submitted = products.filter(p => ["ready_for_review", "approved", "changes_requested"].includes(p.status));
    for (const event of audit) {
      const review = record(record(event.details).completionReview);
      const reviewer = typeof review.reviewerUserId === "string" ? review.reviewerUserId : null;
      if (issue.status !== "done" || !criteria.length || !criteriaDigest || event.action !== "issue.completion_accepted"
        || event.origin !== "server" || event.actorType !== "user" || event.actorId !== reviewer || isSyntheticUser(reviewer)
        || record(event.details).reason !== "issue_completion_accepted" || review.version !== 1 || review.criteriaDigest !== criteriaDigest
        || event.createdAt.getTime() < latestCriteria || !submitted.length || !Array.isArray(review.documents)) continue;
      if (!Array.isArray(review.workProductIds) || JSON.stringify([...new Set(review.workProductIds)].sort()) !== JSON.stringify(submitted.map(p => p.id).sort())
        || review.documents.length !== submitted.length) continue;
      const proofs: Evidence[] = [];
      for (const product of submitted) {
        const pinned = record(review.documents.find(d => record(d).workProductId === product.id));
        const key = record(product.metadata).documentKey;
        const doc = docRows.find(d => d.key === key && d.doc.id === pinned.documentId)?.doc;
        const head = revisions.find(r => r.documentId === doc?.id && r.id === doc?.latestRevisionId && r.revisionNumber === doc?.latestRevisionNumber && r.body === doc?.latestBody);
        const creator = record(pinned.revisionCreator);
        if (product.type !== "document" || !doc || !head || key !== pinned.documentKey
          || pinned.revisionId !== head.id || pinned.revisionNumber !== head.revisionNumber
          || pinned.sha256 !== createHash("sha256").update(head.body, "utf8").digest("hex")
          || creator.agentId !== head.agentId || creator.userId !== head.userId) { proofs.length = 0; break; }
        // Review authority comes only from the complete immutable server closure,
        // never from a product author's mutable acceptance metadata.
        const proof = independentDocumentCompletion({ issueStatus: issue.status, criteriaPresent: true, criteriaDigest,
          authorUserIds: head.userId ? [head.userId] : [], authorAgentIds: head.agentId ? [head.agentId] : [], accountability,
          document: doc, product: { ...product, metadata: { documentKey: key, acceptance: {
            criteriaDigest, acceptedByUserId: reviewer, acceptedAt: event.createdAt.toISOString(),
            acceptedRevisionId: head.id, acceptedRevisionNumber: head.revisionNumber,
          } } } });
        if (!proof) { proofs.length = 0; break; }
        proofs.push(proof);
      }
      for (const proof of proofs) if (!evidence.some(e => e.revisionId === proof.revisionId)) evidence.push(proof);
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
    const [goalRows, root] = await Promise.all([
      db.select().from(goals).where(eq(goals.companyId, companyId)),
      getDefaultCompanyGoal(db, companyId),
    ]);
    if (!goalRows.some(g => g.id === goalId)) throw notFound("Goal not found");
    const descendantIds = goalRows.filter(g => {
      const chain = contributionGoalPath(companyId, g.id, goalRows);
      return chain.complete && chain.path.some(p => p.id === goalId);
    }).map(g => g.id);
    const effectiveGoal = sql<string>`coalesce(${issues.goalId}, ${projects.goalId}, case when ${issues.projectId} is null then ${root?.id ?? null}::uuid else null end)`;
    const rows = descendantIds.length ? await db.select({ issue: { id: issues.id, goalId: issues.goalId, goalContribution: issues.goalContribution,
      projectId: issues.projectId, definitionOfDone: issues.definitionOfDone, status: issues.status, executionState: issues.executionState, executionPolicy: issues.executionPolicy },
      projectGoalId: projects.goalId }).from(issues)
      .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, companyId)))
      .where(and(eq(issues.companyId, companyId), visibleWhere, sql`${issues.goalContribution} ->> 'mode' IS DISTINCT FROM 'unlinked'`, inArray(effectiveGoal, descendantIds))) : [];
    const eligible = rows.filter(r => r.issue.status === "done" && issueGoalContributionSchema.safeParse(r.issue.goalContribution).success);
    const proofData = eligible.length ? await loadProof(companyId, eligible.map(r => r.issue.id)) : undefined;
    const tasks: Array<{ id: string; goalId: string | null; legacy: boolean; verified: boolean }> = [];
    for (const { issue, projectGoalId } of rows) {
      const effective = issue.goalId ?? projectGoalId ?? (!issue.projectId ? root?.id ?? null : null);
      const explicit = issueGoalContributionSchema.safeParse(issue.goalContribution);
      const c = explicit.success && explicit.data.mode === "linked" && issue.status === "done" ? await context(companyId, issue, goalRows, projectGoalId, root?.id ?? null, proofData) : null;
      tasks.push({ id: issue.id, goalId: effective, legacy: !explicit.success, verified: c?.completion.state === "verified" });
    }
    return rollupGoalContributions(companyId, goalId, goalRows, tasks);
  }
  return { forIssue, forGoal };
}
