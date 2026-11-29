// AgentDash: scoped assistant review reuses the bridge credential, exact readback
// handles, and canonical execution-policy PATCH acceptance. It cannot approve.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { assistantReviewerDelegations, authUsers, bridgeEndpoints, companies, companyMemberships, documentRevisions, documents, featureFlags, issueDocuments, issues, issueWorkProducts, projectAccess, projects, stewardInboxActionHandles } from "@paperclipai/db";
import { FEATURE_FLAG_KEYS, definitionOfDoneSchema } from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { insertActivity, publishActivity } from "./activity-log.js";
import { digestIssueIntentFacts } from "./issue-mutation-actions.js";
import { issuePatchActions, type IssuePatchContext } from "./issue-patch-actions.js";
import { issuePatchHooks } from "./issue-patch-hooks.js";
import { normalizeIssueExecutionPolicy, parseIssueExecutionState } from "./issue-execution-policy.js";
import { stewardWorkService } from "./steward-work.js";
import { framedSlice } from "./steward-work.js";
import type { heartbeatService } from "./heartbeat.js";
import type { currentBoardIdentity } from "./current-board-identity.js";

const HANDLE_KIND = "assistant_review";
type Issue = typeof issues.$inferSelect;
type Delegation = typeof assistantReviewerDelegations.$inferSelect;
type Runtime = Pick<ReturnType<typeof heartbeatService>, "wakeup" | "cancelRun" | "reportRunActivity">;
type OwnerProof = ReturnType<typeof currentBoardIdentity>;
export type AssistantReviewOutcome = "accept" | "return" | "await_evidence";
type EvidenceResolution = "not_submitted" | "verified" | "unsupported_type" | "missing_document_key" | "unmatched_document_key" | "missing_revision" | "revision_mismatch" | "unknown_creator" | "self_authored";
type ReviewPin = { digest: string; roundId: string; stageId: string; criteria: unknown; documents: Array<{ documentId: string; key: string; revisionId: string | null; revision: number; sha256: string; authorAgentId: string | null; authorUserId: string | null }>; evidence: Array<{ id: string; type: string; status: string; metadata: unknown; submitted: boolean; documentKey: string | null; resolution: EvidenceResolution }>; evidenceCoverage: { submitted: number; verified: number; unresolved: number } };
type ReviewProposal = { delegationId: string; issueId: string; outcome: AssistantReviewOutcome; note: string; pin: ReviewPin; receipt?: Record<string, unknown> };

export function personalAssistantReviewerService(db: Db, runtime: Runtime) {

  async function currentOwner(executor: Db, companyId: string, userId: string, proof: OwnerProof) {
    const profile = await proof.read(executor, companyId);
    if (!profile.membership || profile.membership.status !== "active" || profile.userId !== userId) throw forbidden("Active reviewer membership is required");
    for (const witness of [...profile.witnesses].sort((a, b) => a.key.localeCompare(b.key))) await executor.execute(witness.lock);
    const fresh = await proof.read(executor, companyId);
    if (!fresh.membership || fresh.membership.status !== "active" || fresh.userId !== userId) throw forbidden("Reviewer authority changed");
    proof.checkTime();
  }

  // The endpoint remains type:none at the HTTP boundary. Only this narrow
  // service resolves its human, and all checks are repeated on the write tx.
  async function endpoint(executor: Db, endpointId: string, lock = false) {
    const query = executor.select().from(bridgeEndpoints).where(and(eq(bridgeEndpoints.id, endpointId), isNull(bridgeEndpoints.revokedAt)));
    const [row] = await query;
    if (!row || !row.enrolledAt || !row.capabilities.includes("bridge:work")) throw forbidden("An approved bridge:work endpoint is required");
    const userQuery = executor.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.id, row.userId));
    const [user] = await (lock ? userQuery.for("share") : userQuery);
    if (!user) throw forbidden("The bound reviewer principal is no longer active");
    if (lock) {
      // Native authority lock order: the human precedes their credential.
      const [fresh] = await query.for("share");
      if (!fresh || fresh.userId !== row.userId || fresh.companyId !== row.companyId || !fresh.enrolledAt || !fresh.capabilities.includes("bridge:work")) throw forbidden("The endpoint binding changed");
    }
    const memberQuery = executor.select().from(companyMemberships).where(and(eq(companyMemberships.companyId, row.companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, row.userId), eq(companyMemberships.status, "active")));
    const flagQuery = executor.select().from(featureFlags).where(and(eq(featureFlags.companyId, row.companyId), eq(featureFlags.flagKey, FEATURE_FLAG_KEYS.COWORKER_BRIDGE), eq(featureFlags.enabled, true)));
    const [member] = await (lock ? memberQuery.for("share") : memberQuery);
    const [flag] = await (lock ? flagQuery.for("share") : flagQuery);
    if (!member || !flag) throw forbidden("Active membership and enabled co-worker bridge are required");
    return row;
  }

  function activeReview(issue: Issue, userId: string, stageId?: string) {
    const state = parseIssueExecutionState(issue.executionState);
    const policy = normalizeIssueExecutionPolicy(issue.executionPolicy);
    const stage = policy?.stages.find(candidate => candidate.id === state?.currentStageId);
    if (issue.status !== "in_review" || state?.status !== "pending" || state.currentStageType !== "review" || stage?.type !== "review" ||
      state.currentParticipant?.type !== "user" || state.currentParticipant.userId !== userId || issue.assigneeUserId !== userId || issue.assigneeAgentId ||
      !stage.participants.some(p => p.type === "user" && p.userId === userId) || (stageId && stageId !== stage.id)) {
      throw conflict("Only the active human review stage can be delegated");
    }
    if (state.returnAssignee?.type === "user" && state.returnAssignee.userId === userId) throw conflict("An author cannot review their own work");
    return state;
  }

  async function pin(executor: Db, issue: Issue, delegation: Delegation, lock = false): Promise<ReviewPin> {
    const state = activeReview(issue, delegation.delegatorUserId, delegation.stageId);
    if (!state.reviewRoundId) throw conflict("This legacy review needs a fresh delegation before pickup");
    const docQuery = executor.select({ documentId: documents.id, key: issueDocuments.key, revisionId: documents.latestRevisionId, revision: documents.latestRevisionNumber, body: documents.latestBody, authorAgentId: documents.updatedByAgentId, authorUserId: documents.updatedByUserId })
      .from(issueDocuments).innerJoin(documents, and(eq(documents.id, issueDocuments.documentId), eq(documents.companyId, issue.companyId)))
      .where(and(eq(issueDocuments.issueId, issue.id), eq(issueDocuments.companyId, issue.companyId))).orderBy(issueDocuments.key);
    const docs = await (lock ? docQuery.for("share") : docQuery);
    const productQuery = executor.select().from(issueWorkProducts).where(and(eq(issueWorkProducts.issueId, issue.id), eq(issueWorkProducts.companyId, issue.companyId))).orderBy(issueWorkProducts.id);
    const products = await (lock ? productQuery.for("share") : productQuery);
    const revisionIds = docs.flatMap(doc => doc.revisionId ? [doc.revisionId] : []);
    const revisionQuery = executor.select().from(documentRevisions).where(and(eq(documentRevisions.companyId, issue.companyId), inArray(documentRevisions.id, revisionIds)));
    const revisions = revisionIds.length ? await (lock ? revisionQuery.for("share") : revisionQuery) : [];
    const documentPins: ReviewPin["documents"] = [];
    // All submitted products remain visible, including unsupported/unbound
    // evidence. A requester-authored brief is context unless submitted as a
    // deliverable. Only native document revisions can establish independence.
    const evidence = products.map(product => {
      const submitted = ["ready_for_review", "approved", "changes_requested"].includes(product.status);
      const key = (product.metadata as { documentKey?: unknown } | null)?.documentKey;
      const documentKey = typeof key === "string" && key.trim() ? key : null;
      let resolution: EvidenceResolution = "not_submitted";
      if (submitted) {
        const doc = docs.find(candidate => candidate.key === documentKey);
        const revision = doc && revisions.find(candidate => candidate.id === doc.revisionId && candidate.documentId === doc.documentId);
        if (product.type !== "document") resolution = "unsupported_type";
        else if (!documentKey) resolution = "missing_document_key";
        else if (!doc) resolution = "unmatched_document_key";
        else if (!revision) resolution = "missing_revision";
        else if (revision.createdByUserId === delegation.delegatorUserId || doc.authorUserId === delegation.delegatorUserId) resolution = "self_authored";
        else if (Boolean(revision.createdByAgentId) === Boolean(revision.createdByUserId) || Boolean(doc.authorAgentId) === Boolean(doc.authorUserId)) resolution = "unknown_creator";
        else if (revision.body !== doc.body || revision.revisionNumber !== doc.revision || revision.createdByAgentId !== doc.authorAgentId || revision.createdByUserId !== doc.authorUserId) resolution = "revision_mismatch";
        else {
          resolution = "verified";
          if (!documentPins.some(pin => pin.documentId === doc.documentId)) {
            documentPins.push({documentId:doc.documentId,key:doc.key,revisionId:revision.id,revision:revision.revisionNumber,sha256:createHash("sha256").update(revision.body).digest("hex"),authorAgentId:revision.createdByAgentId,authorUserId:revision.createdByUserId});
          }
        }
      }
      return { id:product.id, type:product.type, status:product.status, metadata:product.metadata, submitted, documentKey, resolution };
    });
    documentPins.sort((a,b) => a.key.localeCompare(b.key));
    const submitted = evidence.filter(item => item.submitted);
    const verified = submitted.filter(item => item.resolution === "verified").length;
    const evidenceCoverage = { submitted:submitted.length, verified, unresolved:submitted.length - verified };
    const criteria = { definitionOfDone: issue.definitionOfDone, reviewRequest: state.reviewRequest };
    const value = { roundId: state.reviewRoundId, stageId: delegation.stageId, criteria, documents: documentPins, evidence, evidenceCoverage };
    return { ...value, digest: digestIssueIntentFacts({ ...value, policy: issue.executionPolicy, state, title: issue.title, description: issue.description, contextHeads: docs.map(({body, ...doc}) => ({...doc, sha256: createHash("sha256").update(body).digest("hex")})), products }) };
  }

  function assertAcceptable(issue: Issue, snapshot: ReviewPin) {
    if (!definitionOfDoneSchema.safeParse(issue.definitionOfDone).success || snapshot.evidenceCoverage.submitted === 0 || snapshot.evidenceCoverage.unresolved !== 0) {
      throw conflict("Acceptance requires criteria and independently authored current native document revisions for every submitted deliverable; request evidence instead");
    }
  }

  async function scoped(executor: Db, endpointId: string, delegationId: string, lock = false) {
    const ep = await endpoint(executor, endpointId, lock);
    const query = executor.select().from(assistantReviewerDelegations).where(and(eq(assistantReviewerDelegations.id, delegationId), eq(assistantReviewerDelegations.companyId, ep.companyId), eq(assistantReviewerDelegations.bridgeEndpointId, ep.id), eq(assistantReviewerDelegations.delegatorUserId, ep.userId), isNull(assistantReviewerDelegations.revokedAt)));
    const [delegation] = await (lock ? query.for("share") : query);
    if (!delegation) throw forbidden("That workflow delegation is absent or revoked");
    return { ep, delegation };
  }

  async function visible(executor: Db, endpointId: string, issueId: string, lock = false) {
    const svc = stewardWorkService(executor);
    const owner = await svc.resolveOwner(endpointId);
    if (svc.isRefusal(owner)) throw forbidden(owner.reason);
    // The active review is assigned to the person; no agent-steward is needed.
    const issue = await svc.findWorkIssue(owner, issueId);
    if (lock && issue.projectId) {
      // Retain the positive visibility witnesses until the outer commit; a
      // concurrent ACL deletion or project visibility change must wait.
      await executor.select({ id: projects.id }).from(projects).where(and(eq(projects.id, issue.projectId), eq(projects.companyId, issue.companyId))).for("share");
      await executor.select().from(projectAccess).where(and(eq(projectAccess.projectId, issue.projectId), eq(projectAccess.principalType, "user"), eq(projectAccess.principalId, owner.userId))).for("share");
      return svc.findWorkIssue(owner, issueId);
    }
    return issue;
  }

  async function listForOwner(companyId: string, issueId: string, userId: string) {
    return {
      delegations: await db.select().from(assistantReviewerDelegations).where(and(eq(assistantReviewerDelegations.companyId, companyId), eq(assistantReviewerDelegations.issueId, issueId), eq(assistantReviewerDelegations.delegatorUserId, userId), isNull(assistantReviewerDelegations.revokedAt))),
      endpoints: await db.select({ id: bridgeEndpoints.id, label: bridgeEndpoints.label }).from(bridgeEndpoints).where(and(eq(bridgeEndpoints.companyId, companyId), eq(bridgeEndpoints.userId, userId), isNotNull(bridgeEndpoints.enrolledAt), isNull(bridgeEndpoints.revokedAt), sql`${bridgeEndpoints.capabilities} @> '["bridge:work"]'::jsonb`)),
    };
  }

  async function delegate(companyId: string, issueId: string, userId: string, endpointId: string, proof: OwnerProof) {
    const publications: Awaited<ReturnType<typeof insertActivity>>[] = [];
    const result = await db.transaction(async tx => {
      const executor = tx as unknown as Db;
      await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
      await currentOwner(executor, companyId, userId, proof);
      const ep = await endpoint(executor, endpointId, true);
      if (ep.companyId !== companyId || ep.userId !== userId) throw forbidden("Delegate only to your own endpoint in this company");
      const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("update");
      if (!issue) throw notFound("Issue not found");
      await visible(executor, endpointId, issue.id, true);
      const state = activeReview(issue, userId);
      const [existing] = await tx.select().from(assistantReviewerDelegations).where(and(eq(assistantReviewerDelegations.companyId, companyId), eq(assistantReviewerDelegations.issueId, issueId), eq(assistantReviewerDelegations.stageId, state.currentStageId!), isNull(assistantReviewerDelegations.revokedAt)));
      if (existing) {
        if (existing.bridgeEndpointId === ep.id && existing.delegatorUserId === userId) return existing;
        if (existing.delegatorUserId === userId) throw conflict("Revoke the existing reviewer delegation before replacing it");
        // The canonical workflow may retain a stage ID when its human reviewer
        // changes. Only the freshly authenticated current reviewer can retire
        // that obsolete scope and create a separate grant to their own endpoint.
        // No authority or old readback is transferred from the former reviewer.
        proof.checkTime();
        await tx.update(assistantReviewerDelegations).set({ revokedAt: new Date() }).where(eq(assistantReviewerDelegations.id, existing.id));
        publications.push(await insertActivity(executor, {
          companyId, actorType: "user", actorId: userId, action: "issue.reviewer_delegation_revoked", entityType: "issue", entityId: issueId,
          details: {
            delegationId: existing.id, stageId: existing.stageId,
            assistantPrincipal: { kind: "bridge_endpoint", id: existing.bridgeEndpointId },
            delegatorUserId: existing.delegatorUserId, reason: "reviewer_replaced", replacedByUserId: userId,
          },
        }, () => proof.checkTime()));
      }
      // Existing pending reviews acquire an explicit round without changing the
      // configured reviewer, policy, assignee or approval requirements.
      proof.checkTime();
      if (!state.reviewRoundId) {
        await tx.update(issues).set({ executionState: { ...issue.executionState, reviewRoundId: randomUUID() } }).where(eq(issues.id, issue.id));
      }
      const [row] = await tx.insert(assistantReviewerDelegations).values({ companyId, issueId, stageId: state.currentStageId!, bridgeEndpointId: ep.id, delegatorUserId: userId }).returning();
      publications.push(await insertActivity(executor, { companyId, actorType: "user", actorId: userId, action: "issue.reviewer_delegated", entityType: "issue", entityId: issueId, details: { delegationId: row.id, stageId: row.stageId, assistantPrincipal: { kind: "bridge_endpoint", id: ep.id }, delegatorUserId: userId } }, () => proof.checkTime()));
      return row;
    });
    for (const publication of publications) publishActivity(publication);
    return result;
  }

  async function revoke(companyId: string, issueId: string, userId: string, delegationId: string, proof: OwnerProof) {
    let publication: Awaited<ReturnType<typeof insertActivity>> | undefined;
    await db.transaction(async tx => {
      await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
      await currentOwner(tx as unknown as Db, companyId, userId, proof);
      proof.checkTime();
      const [row] = await tx.update(assistantReviewerDelegations).set({ revokedAt: new Date() }).where(and(eq(assistantReviewerDelegations.id, delegationId), eq(assistantReviewerDelegations.companyId, companyId), eq(assistantReviewerDelegations.issueId, issueId), eq(assistantReviewerDelegations.delegatorUserId, userId), isNull(assistantReviewerDelegations.revokedAt))).returning();
      if (row) publication = await insertActivity(tx, { companyId, actorType: "user", actorId: userId, action: "issue.reviewer_delegation_revoked", entityType: "issue", entityId: issueId, details: { delegationId, assistantPrincipal: { kind: "bridge_endpoint", id: row.bridgeEndpointId }, delegatorUserId: userId } }, () => proof.checkTime());
    });
    if (publication) publishActivity(publication);
    return { ok: true };
  }

  async function inbox(endpointId: string) {
    const ep = await endpoint(db, endpointId);
    const rows = await db.select().from(assistantReviewerDelegations).where(and(eq(assistantReviewerDelegations.companyId, ep.companyId), eq(assistantReviewerDelegations.bridgeEndpointId, ep.id), eq(assistantReviewerDelegations.delegatorUserId, ep.userId), isNull(assistantReviewerDelegations.revokedAt)));
    const reviews = [];
    for (const row of rows) {
      try {
        const issue = await visible(db, endpointId, row.issueId);
        const snapshot = await pin(db, issue, row);
        reviews.push({ delegationId: row.id, issueId: issue.id, identifier: issue.identifier, title: framedSlice(issue.title, "review-title", 240), criteria: snapshot.criteria, snapshot, pickedUp: row.pickedUpRoundId === snapshot.roundId });
      } catch (error) {
        if (![403, 404, 409].includes((error as { status?: number }).status ?? 0)) throw error;
      }
    }
    return { reviews };
  }

  async function pickup(endpointId: string, delegationId: string) {
    let publication: Awaited<ReturnType<typeof insertActivity>> | undefined;
    const result = await db.transaction(async tx => {
      const ep0 = await endpoint(db, endpointId);
      await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, ep0.companyId)).for("no key update");
      const { ep, delegation } = await scoped(tx as unknown as Db, endpointId, delegationId, true);
      const [issue] = await tx.select().from(issues).where(and(eq(issues.id, delegation.issueId), eq(issues.companyId, ep.companyId))).for("update");
      if (!issue) throw notFound("Issue not found");
      await visible(tx as unknown as Db, endpointId, issue.id, true);
      const snapshot = await pin(tx as unknown as Db, issue, delegation);
      const [picked] = await tx.update(assistantReviewerDelegations).set({ pickedUpRoundId: snapshot.roundId, pickedUpAt: new Date() }).where(and(eq(assistantReviewerDelegations.id, delegationId), sql`${assistantReviewerDelegations.pickedUpRoundId} is distinct from ${snapshot.roundId}::uuid`)).returning();
      if (picked) publication = await insertActivity(tx, { companyId: ep.companyId, actorType: "user", actorId: ep.userId, action: "issue.review_picked_up", entityType: "issue", entityId: issue.id, details: { delegationId, roundId: snapshot.roundId, assistantPrincipal: { kind: "bridge_endpoint", id: ep.id }, delegatorUserId: ep.userId } });
      return { ok: true, delegationId, issueId: issue.id, snapshot, replayed: !picked };
    });
    if (publication) publishActivity(publication);
    return result;
  }

  async function propose(endpointId: string, delegationId: string, outcome: AssistantReviewOutcome, note: string, expectedDigest: string) {
    if (!["accept", "return", "await_evidence"].includes(outcome) || !note.trim() || note.length > 4_000) throw badRequest("A review outcome and a note of 1–4000 characters are required");
    const { ep, delegation } = await scoped(db, endpointId, delegationId);
    const issue = await visible(db, endpointId, delegation.issueId);
    const snapshot = await pin(db, issue, delegation);
    if (snapshot.digest !== expectedDigest || delegation.pickedUpRoundId !== snapshot.roundId) throw conflict("Pick up and read the exact current review before proposing a verdict");
    if (outcome === "accept") assertAcceptable(issue, snapshot);
    const token = randomBytes(32).toString("base64url");
    const payload: ReviewProposal = { delegationId, issueId: issue.id, outcome, note: note.trim(), pin: snapshot };
    await db.insert(stewardInboxActionHandles).values({ token, companyId: ep.companyId, bridgeEndpointId: ep.id, actorUserId: ep.userId, kind: HANDLE_KIND, payload: payload as unknown as Record<string, unknown>, expiresAt: new Date(Date.now() + 15 * 60_000) });
    return { ok: true, handle: token, readback: { issueId: issue.id, identifier: issue.identifier, stageId: snapshot.stageId, roundId: snapshot.roundId, outcome, note: framedSlice(payload.note, "review-note", 4_000), snapshot, assistantPrincipal: { kind: "bridge_endpoint", id: ep.id }, delegatorUserId: ep.userId, humanApproval: "Existing human approval stages and all other approval gates are unchanged." } };
  }

  async function confirm(endpointId: string, token: string) {
    const ep0 = await endpoint(db, endpointId);
    let accepted: Awaited<ReturnType<ReturnType<typeof issuePatchActions>["accept"]>> | undefined;
    let actions: ReturnType<typeof issuePatchActions> | undefined;
    let reviewPublication: Awaited<ReturnType<typeof insertActivity>> | undefined;
    const receipt = await db.transaction(async tx => {
      const executor = tx as unknown as Db;
      await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, ep0.companyId)).for("no key update");
      const [handle] = await tx.select().from(stewardInboxActionHandles).where(and(eq(stewardInboxActionHandles.token, token), eq(stewardInboxActionHandles.bridgeEndpointId, endpointId), eq(stewardInboxActionHandles.companyId, ep0.companyId), eq(stewardInboxActionHandles.kind, HANDLE_KIND))).for("update");
      if (!handle) throw forbidden("Unknown review confirmation");
      const payload = handle.payload as unknown as ReviewProposal;
      const { ep, delegation } = await scoped(executor, endpointId, payload.delegationId, true);
      if (handle.actorUserId !== ep.userId || payload.issueId !== delegation.issueId) throw forbidden("Review principal or scope changed");
      // Revocation is checked even when returning a previously committed receipt.
      if (handle.consumedAt) {
        if (!payload.receipt) throw conflict("Confirmation already consumed");
        return { ...payload.receipt, replayed: true };
      }
      const [issue] = await tx.select().from(issues).where(and(eq(issues.id, delegation.issueId), eq(issues.companyId, ep.companyId))).for("update");
      if (!issue) throw notFound("Issue not found");
      await visible(executor, endpointId, issue.id, true);
      const snapshot = await pin(executor, issue, delegation, true);
      if (snapshot.digest !== payload.pin.digest || snapshot.roundId !== payload.pin.roundId) throw conflict("Review revision, criteria, evidence or round changed; read and propose again");
      if (payload.outcome === "accept") assertAcceptable(issue, snapshot);
      if (handle.expiresAt.getTime() <= Date.now()) throw conflict("Review confirmation expired");
      const provenance = { delegationId: delegation.id, assistantPrincipal: { kind: "bridge_endpoint", id: ep.id }, delegatorUserId: delegation.delegatorUserId, reviewed: snapshot, outcome: payload.outcome, humanJudgment: false };
      const context: IssuePatchContext = {
        companyId: ep.companyId, issueId: issue.id, actorKind: "board", actorSource: "assistant_grant",
        actor: { actorType: "user", actorId: ep.userId, agentId: null, runId: null },
        attribution: provenance, reviewProvenance: provenance, decisionId: randomUUID(),
        intent: { comment: payload.note, ...(payload.outcome === "accept" ? { status: "done" } : payload.outcome === "return" ? { status: "in_progress" } : {}) },
        validate: async (reader, current) => {
          const live = await scoped(reader as Db, endpointId, delegation.id);
          const next = await pin(reader as Db, current, live.delegation);
          if (next.digest !== snapshot.digest) throw conflict("Review changed during acceptance");
          if (payload.outcome === "accept") assertAcceptable(current, next);
        },
        validateResume: async () => { throw forbidden("Review delegation cannot resume work"); },
        validateAssignment: async () => { throw forbidden("Review delegation cannot assign work"); },
      };
      actions = issuePatchActions(db, runtime, issuePatchHooks(db));
      accepted = await actions.accept(context, executor);
      const result = { ok: true, issueId: issue.id, outcome: payload.outcome, roundId: snapshot.roundId, decisionId: accepted.plan.decisionId, mutationId: accepted.mutationId, status: accepted.issue.status };
      reviewPublication = await insertActivity(tx, { companyId: ep.companyId, actorType: "user", actorId: ep.userId, action: "issue.assistant_reviewed", entityType: "issue", entityId: issue.id, details: {
        review: { version: 1, companyId: ep.companyId, issueId: issue.id, roundId: snapshot.roundId, stageId: snapshot.stageId, outcome: payload.outcome,
          criteriaDigest: definitionOfDoneSchema.safeParse(issue.definitionOfDone).success ? createHash("sha256").update(JSON.stringify(definitionOfDoneSchema.parse(issue.definitionOfDone))).digest("hex") : null,
          documents: snapshot.documents.map(doc => ({ documentId: doc.documentId, documentKey: doc.key, revisionId: doc.revisionId, revisionNumber: doc.revision, sha256: doc.sha256, revisionCreator: { agentId: doc.authorAgentId, userId: doc.authorUserId } })),
          workProductIds: snapshot.evidence.filter(item => item.submitted).map(item => item.id), evidenceCoverage: snapshot.evidenceCoverage, assistantPrincipal: { kind: "bridge_endpoint", id: ep.id }, delegatorUserId: ep.userId,
          independent: payload.outcome === "accept", humanJudgment: false, decisionId: result.decisionId, mutationId: result.mutationId },
      } });
      const [spent] = await tx.update(stewardInboxActionHandles).set({ consumedAt: new Date(), payload: { ...payload, receipt: result } as unknown as Record<string, unknown> }).where(and(eq(stewardInboxActionHandles.id, handle.id), isNull(stewardInboxActionHandles.consumedAt), gt(stewardInboxActionHandles.expiresAt, new Date()))).returning({ id: stewardInboxActionHandles.id });
      if (!spent) throw conflict("Review confirmation expired or consumed");
      return result;
    });
    if (accepted && actions) {
      const effects = await actions.dispatch(accepted);
      if (reviewPublication) publishActivity(reviewPublication);
      return { ...receipt, effects };
    }
    return receipt;
  }
  return { listForOwner, delegate, revoke, inbox, pickup, propose, confirm };
}
