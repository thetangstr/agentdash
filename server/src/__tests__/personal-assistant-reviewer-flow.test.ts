import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agents, assistantReviewerDelegations, authUsers, boardApiKeys, bridgeEndpoints, companies, companyMemberships, createDb, documentRevisions, documents, featureFlags, issueComments, issueDocuments, issueExecutionDecisions, issues, issueWorkProducts, stewardInboxActionHandles } from "@paperclipai/db";
import { FEATURE_FLAG_KEYS } from "@paperclipai/shared";
import { bridgeRoutes } from "../routes/bridge.js";
import { issueRoutes } from "../routes/issues.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { hashBearerToken } from "../services/board-auth.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgentDashServer } from "../../../packages/mcp-server/src/index.js";
import { createInboxMcpHandler } from "../../../packages/connect/src/inbox-mcp.mjs";

describe("bound assistant review HTTP with PostgreSQL", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: ReturnType<typeof createDb>, app: express.Express;
  const runtime = { wakeup: vi.fn(async () => ({ id: randomUUID() })), cancelRun: vi.fn(async () => null), reportRunActivity: vi.fn(async () => undefined) };
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("assistant-review-flow-"); db = createDb(temp.connectionString);
    app = express(); app.use(express.json()); app.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
    app.use("/api", bridgeRoutes(db, { issueRuntime: runtime as never, autoDispatchQueuedRuns: false })); app.use(errorHandler);
  });
  beforeEach(() => vi.clearAllMocks()); afterAll(async () => { await temp?.cleanup(); });
  async function fixture(approval = false) {
    const userId = randomUUID(), token = `pcp_board_${randomUUID()}`, bridgeToken = `review-fixture-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Synthetic reviewer", email: `${userId}@test.invalid`, createdAt: new Date(), updatedAt: new Date() });
    const [key] = await db.insert(boardApiKeys).values({ userId, name: "Fixture", keyHash: hashBearerToken(token), expiresAt: new Date(Date.now() + 120_000) }).returning();
    const [company] = await db.insert(companies).values({ name: "Generic other company", issuePrefix: randomUUID().slice(0,8) }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: userId, membershipRole: "member", status: "active" });
    await db.insert(featureFlags).values({ companyId: company.id, flagKey: FEATURE_FLAG_KEYS.COWORKER_BRIDGE, enabled: true });
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Independent author", status: "idle", createdByUserId: userId }).returning();
    const [endpoint] = await db.insert(bridgeEndpoints).values({ companyId: company.id, userId, label: "Approved assistant", tokenHash: hashBearerToken(bridgeToken), enrolledAt: new Date(), approvedByUserId: userId, capabilities: ["bridge:work"] }).returning();
    const stageId = randomUUID(), approvalId = randomUUID();
    const policy = { mode: "normal", commentRequired: true, stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "user", userId, agentId: null }] }, ...(approval ? [{ id: approvalId, type: "approval", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "user", userId, agentId: null }] }] : [])] };
    const dod = { summary: "Reproducible result", criteria: [{ id: "proof", text: "Evidence matches", done: true }] };
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Review synthetic result", createdByUserId: userId, status: "in_review", assigneeUserId: userId, executionPolicy: policy, definitionOfDone: dod, executionState: { status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review", currentParticipant: { type: "user", userId, agentId: null }, returnAssignee: { type: "agent", agentId: agent.id, userId: null }, reviewRequest: { instructions: "Check the result" }, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null } }).returning();
    const [doc] = await db.insert(documents).values({ companyId: company.id, latestBody: "Synthetic result", createdByAgentId: agent.id, updatedByAgentId: agent.id }).returning();
    const [revision] = await db.insert(documentRevisions).values({ companyId: company.id, documentId: doc.id, revisionNumber: 1, body: doc.latestBody, createdByAgentId: agent.id }).returning();
    await db.update(documents).set({ latestRevisionId: revision.id }).where(eq(documents.id,doc.id));
    await db.insert(issueDocuments).values({ companyId: company.id, issueId: issue.id, documentId: doc.id, key: "result" });
    await db.insert(issueWorkProducts).values({ companyId: company.id, issueId: issue.id, type: "document", provider: "agentdash", title: "Result", status: "ready_for_review", metadata: { documentKey: "result" } });
    const owner = { Authorization: `Bearer ${token}` }, assistant = { Authorization: `Bearer ${bridgeToken}` };
    return { userId,key,company,agent,endpoint,issue,doc,revision,stageId,approvalId,owner,assistant,url:`/api/companies/${company.id}/issues/${issue.id}/reviewer-delegations` };
  }
  type F = Awaited<ReturnType<typeof fixture>>;
  async function grant(f:F) { const r=await request(app).post(f.url).set(f.owner).send({endpointId:f.endpoint.id}); expect(r.status,JSON.stringify(r.body)).toBe(201); return r.body; }
  async function prepare(f:F,outcome="accept") { const d=await grant(f); const pick=await request(app).post("/api/bridge/reviews/pickup").set(f.assistant).send({delegationId:d.id}); expect(pick.status,JSON.stringify(pick.body)).toBe(200); const p=await request(app).post("/api/bridge/reviews/propose").set(f.assistant).send({delegationId:d.id,outcome,note:"Verified exact synthetic result",snapshotDigest:pick.body.snapshot.digest}); expect(p.status,JSON.stringify(p.body)).toBe(200); return {d,p:p.body,pick:pick.body}; }
  async function confirm(f:F,token:string) {return request(app).post("/api/bridge/reviews/confirm").set(f.assistant).send({token});}
  async function counts(f:F) { return { issue:(await db.select().from(issues).where(eq(issues.id,f.issue.id)))[0],comments:await db.select().from(issueComments).where(eq(issueComments.issueId,f.issue.id)),decisions:await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId,f.issue.id)) }; }

  async function secondDeliverable(f:F) {
    const [doc] = await db.insert(documents).values({companyId:f.company.id,latestBody:"Second result",createdByAgentId:f.agent.id,updatedByAgentId:f.agent.id}).returning();
    const [revision] = await db.insert(documentRevisions).values({companyId:f.company.id,documentId:doc.id,revisionNumber:1,body:doc.latestBody,createdByAgentId:f.agent.id}).returning();
    await db.update(documents).set({latestRevisionId:revision.id}).where(eq(documents.id,doc.id));
    await db.insert(issueDocuments).values({companyId:f.company.id,issueId:f.issue.id,documentId:doc.id,key:"second"});
    const [product] = await db.insert(issueWorkProducts).values({companyId:f.company.id,issueId:f.issue.id,type:"document",provider:"agentdash",title:"Second result",status:"ready_for_review",metadata:{documentKey:"second"}}).returning();
    return {doc,revision,product};
  }

  it.each([
    ["missing document key", "missing_document_key"],
    ["unmatched document key", "unmatched_document_key"],
    ["unsupported submitted kind", "unsupported_type"],
    ["missing revision", "missing_revision"],
    ["nonexistent revision", "missing_revision"],
    ["unknown revision creator", "unknown_creator"],
    ["reviewer-authored revision", "self_authored"],
    ["revision body mismatch", "revision_mismatch"],
    ["revision number mismatch", "revision_mismatch"],
  ])("does not hide %s beside a valid submitted document",async (kind,reason)=>{
    const f=await fixture(),second=await secondDeliverable(f);
    if(kind==="missing document key")await db.update(issueWorkProducts).set({metadata:{}}).where(eq(issueWorkProducts.id,second.product.id));
    if(kind==="unmatched document key")await db.update(issueWorkProducts).set({metadata:{documentKey:"absent"}}).where(eq(issueWorkProducts.id,second.product.id));
    if(kind==="unsupported submitted kind")await db.update(issueWorkProducts).set({type:"pull_request",status:"approved",metadata:{documentKey:"result"}}).where(eq(issueWorkProducts.id,second.product.id));
    if(kind==="missing revision")await db.update(documents).set({latestRevisionId:null}).where(eq(documents.id,second.doc.id));
    if(kind==="nonexistent revision")await db.update(documents).set({latestRevisionId:randomUUID()}).where(eq(documents.id,second.doc.id));
    if(kind==="unknown revision creator")await db.update(documentRevisions).set({createdByAgentId:null}).where(eq(documentRevisions.id,second.revision.id));
    if(kind==="reviewer-authored revision")await db.update(documentRevisions).set({createdByAgentId:null,createdByUserId:f.userId}).where(eq(documentRevisions.id,second.revision.id));
    if(kind==="revision body mismatch")await db.update(documentRevisions).set({body:"Different immutable result"}).where(eq(documentRevisions.id,second.revision.id));
    if(kind==="revision number mismatch")await db.update(documentRevisions).set({revisionNumber:2}).where(eq(documentRevisions.id,second.revision.id));
    const d=await grant(f),pick=await request(app).post("/api/bridge/reviews/pickup").set(f.assistant).send({delegationId:d.id});expect(pick.status).toBe(200);
    const body={delegationId:d.id,outcome:"accept",note:"Cannot accept an incomplete evidence set",snapshotDigest:pick.body.snapshot.digest};
    expect((await request(app).post("/api/bridge/reviews/propose").set(f.assistant).send(body)).status).toBe(409);
    const proposed=await request(app).post("/api/bridge/reviews/propose").set(f.assistant).send({...body,outcome:"await_evidence"});expect(proposed.status).toBe(200);
    expect(proposed.body.readback.snapshot.evidenceCoverage).toEqual({submitted:2,verified:1,unresolved:1});
    expect(proposed.body.readback.snapshot.evidence).toEqual(expect.arrayContaining([expect.objectContaining({id:second.product.id,resolution:reason})]));
    expect((await confirm(f,proposed.body.handle)).status).toBe(200);
    const state=await counts(f);expect(state.issue.status).toBe("in_review");expect(state.decisions).toHaveLength(0);expect(runtime.wakeup).not.toHaveBeenCalled();
    const [audit]=await db.select().from(activityLog).where(and(eq(activityLog.entityId,f.issue.id),eq(activityLog.action,"issue.assistant_reviewed")));
    expect(audit.details).toMatchObject({review:{independent:false,evidenceCoverage:{submitted:2,verified:1,unresolved:1}}});
  });

  it("accepts the entire supported submitted set without treating the owner's brief as a deliverable",async()=>{
    const f=await fixture(),second=await secondDeliverable(f);
    const [brief]=await db.insert(documents).values({companyId:f.company.id,latestBody:"Owner's task brief",createdByUserId:f.userId,updatedByUserId:f.userId}).returning();
    await db.insert(issueDocuments).values({companyId:f.company.id,issueId:f.issue.id,documentId:brief.id,key:"brief"});
    await db.insert(issueWorkProducts).values({companyId:f.company.id,issueId:f.issue.id,type:"pull_request",provider:"fixture",title:"Unsubmitted draft",status:"draft"});
    const {p}=await prepare(f);expect(p.readback.snapshot.evidenceCoverage).toEqual({submitted:2,verified:2,unresolved:0});
    expect(p.readback.snapshot.documents.map((doc:{documentId:string})=>doc.documentId).sort()).toEqual([f.doc.id,second.doc.id].sort());
    expect((await confirm(f,p.handle)).status).toBe(200);expect((await counts(f)).issue.status).toBe("done");
    const [audit]=await db.select().from(activityLog).where(and(eq(activityLog.entityId,f.issue.id),eq(activityLog.action,"issue.assistant_reviewed")));
    expect((audit.details as {review:{workProductIds:string[]}}).review.workProductIds).toHaveLength(2);
  });

  it("returns incomplete submitted evidence without claiming independent acceptance",async()=>{
    const f=await fixture();await db.insert(issueWorkProducts).values({companyId:f.company.id,issueId:f.issue.id,type:"link",provider:"fixture",title:"Unverified link",status:"changes_requested"});
    const {p}=await prepare(f,"return");expect(p.readback.snapshot.evidenceCoverage.unresolved).toBe(1);
    expect((await confirm(f,p.handle)).status).toBe(200);expect((await counts(f)).issue.status).toBe("in_progress");expect(runtime.wakeup).toHaveBeenCalledTimes(1);
  });

  it("refuses a submitted evidence insertion committed after readback",async()=>{
    const f=await fixture(),{p}=await prepare(f);await secondDeliverable(f);
    expect((await confirm(f,p.handle)).status).toBe(409);expect((await counts(f)).decisions).toHaveLength(0);expect(runtime.wakeup).not.toHaveBeenCalled();
  });

  it("serializes a late submitted insert behind confirmation through the immediate issue FK",async()=>{
    const f=await fixture(),{p}=await prepare(f),gate=19731129;
    let release!:()=>void,ready!:()=>void;
    const held=new Promise<void>(resolve=>{ready=resolve}),go=new Promise<void>(resolve=>{release=resolve});
    const holder=db.transaction(async tx=>{await tx.execute(sql`select pg_advisory_xact_lock(${gate}::bigint)`);ready();await go;});
    await held;
    await db.execute(sql.raw(`CREATE FUNCTION pause_review_evidence_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'issue.assistant_reviewed' THEN PERFORM pg_advisory_xact_lock(${gate}); END IF; RETURN NEW; END $$`));
    await db.execute(sql.raw("CREATE TRIGGER pause_review_evidence_test BEFORE INSERT ON activity_log FOR EACH ROW EXECUTE FUNCTION pause_review_evidence_test()"));
    const pending=confirm(f,p.handle).then(result=>result);
    let insertion:Promise<unknown>|undefined;
    try {
      let confirmPid=0;
      await vi.waitFor(async()=>{const rows=await db.execute(sql`select pid from pg_locks where locktype='advisory' and objid=${gate} and not granted`);expect(rows).toHaveLength(1);confirmPid=Number(rows[0].pid);},{timeout:4000,interval:10});
      let writerPid=0;
      insertion=db.transaction(async tx=>{const rows=await tx.execute(sql`select pg_backend_pid() as pid`);writerPid=Number(rows[0].pid);await tx.insert(issueWorkProducts).values({companyId:f.company.id,issueId:f.issue.id,type:"link",provider:"fixture",title:"Late evidence",status:"ready_for_review"});});
      await vi.waitFor(async()=>{expect(writerPid).toBeGreaterThan(0);const rows=await db.execute(sql`select pg_blocking_pids(${writerPid}) as blockers`);expect(rows[0].blockers).toContain(confirmPid);},{timeout:4000,interval:10});
      release();await holder;expect((await pending).status).toBe(200);await insertion;
      const [audit]=await db.select().from(activityLog).where(and(eq(activityLog.entityId,f.issue.id),eq(activityLog.action,"issue.assistant_reviewed")));
      expect((audit.details as {review:{workProductIds:string[]}}).review.workProductIds).toHaveLength(1);
      expect(await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId,f.issue.id))).toHaveLength(2);
    } finally {release();await holder;await pending;await insertion;await db.execute(sql.raw("DROP TRIGGER pause_review_evidence_test ON activity_log; DROP FUNCTION pause_review_evidence_test()"));}
  });

  it("idempotently grants and picks up legacy review without a profile or agent steward",async()=>{
    const f=await fixture(),d=await grant(f); expect((await grant(f)).id).toBe(d.id);
    const r=await Promise.all([1,2].map(()=>request(app).post("/api/bridge/reviews/pickup").set(f.assistant).send({delegationId:d.id})));
    expect(r.every(v=>v.status===200)).toBe(true); expect(r.filter(v=>v.body.replayed===false)).toHaveLength(1);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.entityId,f.issue.id),eq(activityLog.action,"issue.review_picked_up")))).toHaveLength(1); expect(runtime.wakeup).not.toHaveBeenCalled();
  });

  it("lets only the new current reviewer replace superseded scope after a canonical policy change",async()=>{
    const f=await fixture(true),{p,d}=await prepare(f),nextUser=randomUUID(),nextToken=`pcp_board_${randomUUID()}`,nextBridge=`review-fixture-${randomUUID()}`;
    await db.insert(authUsers).values({id:nextUser,name:"New reviewer",email:`${nextUser}@test.invalid`,createdAt:new Date(),updatedAt:new Date()});
    await db.insert(boardApiKeys).values({userId:nextUser,name:"New reviewer",keyHash:hashBearerToken(nextToken),expiresAt:new Date(Date.now()+120_000)});
    await db.insert(companyMemberships).values({companyId:f.company.id,principalType:"user",principalId:nextUser,membershipRole:"member",status:"active"});
    const [ep]=await db.insert(bridgeEndpoints).values({companyId:f.company.id,userId:nextUser,label:"New reviewer assistant",tokenHash:hashBearerToken(nextBridge),enrolledAt:new Date(),approvedByUserId:nextUser,capabilities:["bridge:work"]}).returning();
    const nextOwner={Authorization:`Bearer ${nextToken}`},nextAssistant={Authorization:`Bearer ${nextBridge}`};
    // Exercise the supported dashboard PATCH, retaining the supplied stage ID.
    const policyApp=express();policyApp.use(express.json());policyApp.use(actorMiddleware(db,{deploymentMode:"authenticated"}));policyApp.use("/api",issueRoutes(db,{} as never));policyApp.use(errorHandler);
    const changed=await request(policyApp).patch(`/api/issues/${f.issue.id}`).set(f.owner).send({executionPolicy:{mode:"normal",commentRequired:true,stages:[{id:f.stageId,type:"review",approvalsNeeded:1,participants:[{id:randomUUID(),type:"user",userId:nextUser,agentId:null}]},{id:f.approvalId,type:"approval",approvalsNeeded:1,participants:[{id:randomUUID(),type:"user",userId:f.userId,agentId:null}]}]}});
    expect(changed.status,JSON.stringify(changed.body)).toBe(200);expect(changed.body.executionState).toMatchObject({currentStageId:f.stageId,currentParticipant:{userId:nextUser}});
    expect((await request(app).post(f.url).set(f.owner).send({endpointId:f.endpoint.id})).status).toBeGreaterThanOrEqual(400);
    await db.update(companyMemberships).set({status:"inactive"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.userId)));
    const replacement=await request(app).post(f.url).set(nextOwner).send({endpointId:ep.id});expect(replacement.status,JSON.stringify(replacement.body)).toBe(201);
    expect(replacement.body).toMatchObject({delegatorUserId:nextUser,bridgeEndpointId:ep.id,stageId:f.stageId});expect(replacement.body.id).not.toBe(d.id);
    expect((await db.select().from(assistantReviewerDelegations).where(eq(assistantReviewerDelegations.id,d.id)))[0].revokedAt).not.toBeNull();
    expect((await request(app).post(f.url).set(nextOwner).send({endpointId:ep.id})).body.id).toBe(replacement.body.id);
    // A reactivated old principal cannot replay the superseded readback.
    await db.update(companyMemberships).set({status:"active"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.userId)));
    expect((await confirm(f,p.handle)).status).toBe(403);
    const picked=await request(app).post("/api/bridge/reviews/pickup").set(nextAssistant).send({delegationId:replacement.body.id});expect(picked.status).toBe(200);
    const proposed=await request(app).post("/api/bridge/reviews/propose").set(nextAssistant).send({delegationId:replacement.body.id,outcome:"accept",note:"New reviewer checked exact result",snapshotDigest:picked.body.snapshot.digest});expect(proposed.status).toBe(200);
    expect((await request(app).post("/api/bridge/reviews/confirm").set(nextAssistant).send({token:proposed.body.handle})).status).toBe(200);
    expect((await counts(f)).issue.executionState).toMatchObject({currentStageId:f.approvalId,currentStageType:"approval",currentParticipant:{userId:f.userId},completedStageIds:[f.stageId]});
    const retired=await db.select().from(activityLog).where(and(eq(activityLog.entityId,f.issue.id),eq(activityLog.action,"issue.reviewer_delegation_revoked")));
    expect(retired).toHaveLength(1);expect(retired[0]).toMatchObject({actorId:nextUser,origin:"server",details:{delegationId:d.id,reason:"reviewer_replaced",delegatorUserId:f.userId,replacedByUserId:nextUser}});
  });

  it("requires explicit revoke before the same human changes assistant endpoints",async()=>{
    const f=await fixture(),d=await grant(f);const [other]=await db.insert(bridgeEndpoints).values({companyId:f.company.id,userId:f.userId,label:"Other approved assistant",tokenHash:hashBearerToken(randomUUID()),enrolledAt:new Date(),approvedByUserId:f.userId,capabilities:["bridge:work"]}).returning();
    expect((await request(app).post(f.url).set(f.owner).send({endpointId:other.id})).status).toBe(409);
    expect((await db.select().from(assistantReviewerDelegations).where(eq(assistantReviewerDelegations.id,d.id)))[0].revokedAt).toBeNull();
  });
  it("accepts independently authored evidence once and audits assistant separately from delegator",async()=>{
    const f=await fixture(),{p}=await prepare(f); expect((await counts(f)).decisions).toHaveLength(0);
    const both=await Promise.all([confirm(f,p.handle),confirm(f,p.handle)]); expect(both.every(r=>r.status===200),JSON.stringify(both.map(r=>r.body))).toBe(true);
    const state=await counts(f); expect(state.issue.status).toBe("done"); expect(state.decisions).toHaveLength(1); expect(state.comments).toHaveLength(1);
    const rows=await db.select().from(activityLog).where(and(eq(activityLog.entityId,f.issue.id),eq(activityLog.action,"issue.assistant_reviewed"))); expect(rows).toHaveLength(1); expect(rows[0].origin).toBe("server");
    const review=(rows[0].details as {review:Record<string,unknown>}).review; expect(review).toMatchObject({outcome:"accept",independent:true,humanJudgment:false,delegatorUserId:f.userId,assistantPrincipal:{kind:"bridge_endpoint",id:f.endpoint.id}});
    expect(review.documents).toEqual([expect.objectContaining({documentId:f.doc.id,revisionId:f.revision.id,revisionCreator:{agentId:f.agent.id,userId:null},sha256:createHash("sha256").update(f.doc.latestBody).digest("hex")})]);
  });
  it("retains the subsequent human approval stage",async()=>{
    const f=await fixture(true),{p}=await prepare(f); const r=await confirm(f,p.handle); expect(r.status,JSON.stringify(r.body)).toBe(200);
    const state=await counts(f); expect(state.issue.status).toBe("in_review"); expect(state.issue.executionState).toMatchObject({currentStageId:f.approvalId,currentStageType:"approval",completedStageIds:[f.stageId]});
    expect((await request(app).post(f.url).set(f.owner).send({endpointId:f.endpoint.id})).status).toBe(409);
  });
  it.each(["return","await_evidence"])("%s never fabricates accepted completion",async outcome=>{
    const f=await fixture(),{p}=await prepare(f,outcome),r=await confirm(f,p.handle); expect(r.status,JSON.stringify(r.body)).toBe(200);
    const state=await counts(f); expect(state.issue.status).toBe(outcome==="return"?"in_progress":"in_review");
    if(outcome==="return") {expect(state.issue.assigneeAgentId).toBe(f.agent.id);expect(runtime.wakeup).toHaveBeenCalledTimes(1);} else {expect(state.decisions).toHaveLength(0);expect(runtime.wakeup).not.toHaveBeenCalled();}
  });
  it.each(["document","criteria","round","reviewer","delegation","endpoint","membership","flag"])("refuses stale/revoked %s without decision, comment, consumption or wake",async kind=>{
    const f=await fixture(),{p,d}=await prepare(f); const before=await counts(f);
    if(kind==="document")await db.update(documents).set({latestBody:"New result",latestRevisionId:randomUUID(),latestRevisionNumber:2}).where(eq(documents.id,f.doc.id));
    if(kind==="criteria")await db.update(issues).set({definitionOfDone:{summary:"Changed",criteria:[]}}).where(eq(issues.id,f.issue.id));
    if(kind==="round")await db.update(issues).set({executionState:{...before.issue.executionState,reviewRoundId:randomUUID()}}).where(eq(issues.id,f.issue.id));
    if(kind==="reviewer")await db.update(issues).set({assigneeUserId:"another-reviewer"}).where(eq(issues.id,f.issue.id));
    if(kind==="delegation")await db.update(assistantReviewerDelegations).set({revokedAt:new Date()}).where(eq(assistantReviewerDelegations.id,d.id));
    if(kind==="endpoint")await db.update(bridgeEndpoints).set({revokedAt:new Date()}).where(eq(bridgeEndpoints.id,f.endpoint.id));
    if(kind==="membership")await db.update(companyMemberships).set({status:"inactive"}).where(eq(companyMemberships.companyId,f.company.id));
    if(kind==="flag")await db.update(featureFlags).set({enabled:false}).where(eq(featureFlags.companyId,f.company.id));
    expect((await confirm(f,p.handle)).status).toBeGreaterThanOrEqual(400); const after=await counts(f);expect(after.decisions).toHaveLength(0);expect(after.comments).toHaveLength(0);expect(runtime.wakeup).not.toHaveBeenCalled();
    expect((await db.select().from(stewardInboxActionHandles).where(eq(stewardInboxActionHandles.token,p.handle)))[0].consumedAt).toBeNull();
  });
  it("rejects own or unknown artifact authors while permitting await-evidence",async()=>{
    const f=await fixture(),d=await grant(f);await db.update(documents).set({updatedByAgentId:null,updatedByUserId:f.userId}).where(eq(documents.id,f.doc.id));
    const pick=await request(app).post("/api/bridge/reviews/pickup").set(f.assistant).send({delegationId:d.id});expect(pick.status).toBe(200);
    const body={delegationId:d.id,outcome:"accept",note:"Checked",snapshotDigest:pick.body.snapshot.digest};expect((await request(app).post("/api/bridge/reviews/propose").set(f.assistant).send(body)).status).toBe(409);
    expect((await request(app).post("/api/bridge/reviews/propose").set(f.assistant).send({...body,outcome:"await_evidence"})).status).toBe(200);
    await db.update(documents).set({updatedByUserId:null}).where(eq(documents.id,f.doc.id));const unknown=await request(app).post("/api/bridge/reviews/pickup").set(f.assistant).send({delegationId:d.id});expect((await request(app).post("/api/bridge/reviews/propose").set(f.assistant).send({...body,snapshotDigest:unknown.body.snapshot.digest})).status).toBe(409);
  });
  it("denies foreign endpoint/scope and pending enrollment",async()=>{
    const a=await fixture(),b=await fixture();expect((await request(app).post(a.url).set(a.owner).send({endpointId:b.endpoint.id})).status).toBe(403);const d=await grant(a);expect((await request(app).post("/api/bridge/reviews/pickup").set(b.assistant).send({delegationId:d.id})).status).toBe(403);
    await db.update(bridgeEndpoints).set({enrolledAt:null}).where(eq(bridgeEndpoints.id,b.endpoint.id));expect((await request(app).post(b.url).set(b.owner).send({endpointId:b.endpoint.id})).status).toBe(403);
  });
  it.each(["key", "membership"])("rechecks direct-human %s revoked after middleware at delegation write",async kind=>{
    const f=await fixture(); const interrupted=express(); interrupted.use(express.json()); interrupted.use(actorMiddleware(db,{deploymentMode:"authenticated"}));
    interrupted.use(async (_req,_res,next)=>{if(kind==="key") await db.update(boardApiKeys).set({revokedAt:new Date()}).where(eq(boardApiKeys.id,f.key.id)); else await db.update(companyMemberships).set({status:"inactive"}).where(eq(companyMemberships.companyId,f.company.id)); next();});
    interrupted.use("/api",bridgeRoutes(db,{issueRuntime:runtime as never,autoDispatchQueuedRuns:false})); interrupted.use(errorHandler);
    const r=await request(interrupted).post(f.url).set(f.owner).send({endpointId:f.endpoint.id}); expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await db.select().from(assistantReviewerDelegations).where(eq(assistantReviewerDelegations.issueId,f.issue.id))).toHaveLength(0); expect(runtime.wakeup).not.toHaveBeenCalled();
  });
  it("denies an assistant-shaped board actor creating scope and a revoked delegation replay",async()=>{
    const f=await fixture();const shaped=express();shaped.use(express.json());shaped.use((req,_res,next)=>{req.actor={type:"board",userId:f.userId,companyIds:[f.company.id],source:"assistant_grant",assistantGrantId:randomUUID()} as typeof req.actor;next();});shaped.use("/api",bridgeRoutes(db));shaped.use(errorHandler);
    expect((await request(shaped).post(f.url).send({endpointId:f.endpoint.id})).status).toBe(403);
    const {p,d}=await prepare(f);expect((await confirm(f,p.handle)).status).toBe(200);await db.update(assistantReviewerDelegations).set({revokedAt:new Date()}).where(eq(assistantReviewerDelegations.id,d.id));expect((await confirm(f,p.handle)).status).toBe(403);expect((await counts(f)).decisions).toHaveLength(1);
  });
  it.each(["key", "membership"])("rechecks revoked %s before owner revocation writes",async kind=>{
    const f=await fixture(),d=await grant(f);const interrupted=express();interrupted.use(express.json());interrupted.use(actorMiddleware(db,{deploymentMode:"authenticated"}));
    interrupted.use(async (_req,_res,next)=>{if(kind==="key")await db.update(boardApiKeys).set({revokedAt:new Date()}).where(eq(boardApiKeys.id,f.key.id));else await db.update(companyMemberships).set({status:"inactive"}).where(eq(companyMemberships.companyId,f.company.id));next();});
    interrupted.use("/api",bridgeRoutes(db,{issueRuntime:runtime as never,autoDispatchQueuedRuns:false}));interrupted.use(errorHandler);
    expect((await request(interrupted).post(`${f.url}/${d.id}/revoke`).set(f.owner).send({})).status).toBeGreaterThanOrEqual(400);
    expect((await db.select().from(assistantReviewerDelegations).where(eq(assistantReviewerDelegations.id,d.id)))[0].revokedAt).toBeNull();expect(runtime.wakeup).not.toHaveBeenCalled();
  });
  it("waits for a concurrent document-head write and refuses its stale readback",async()=>{
    const f=await fixture(),{p}=await prepare(f);let release!:()=>void,locked!:()=>void;
    const held=new Promise<void>(resolve=>{locked=resolve}),go=new Promise<void>(resolve=>{release=resolve});
    const writer=db.transaction(async tx=>{await tx.select().from(documents).where(eq(documents.id,f.doc.id)).for("update");await tx.update(documents).set({latestBody:"Concurrent revision",latestRevisionId:randomUUID(),latestRevisionNumber:2}).where(eq(documents.id,f.doc.id));locked();await go;});
    await held;const pending=confirm(f,p.handle).then(r=>r);release();await writer;const result=await pending;
    expect(result.status).toBe(409);expect((await counts(f)).decisions).toHaveLength(0);expect(runtime.wakeup).not.toHaveBeenCalled();
  });
  it("rolls back canonical decisions and handle spending on a late audit failure",async()=>{
    const f=await fixture(),{p}=await prepare(f);
    await db.execute(sql.raw("CREATE FUNCTION reject_assistant_review_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'issue.assistant_reviewed' THEN RAISE EXCEPTION 'injected late review audit failure'; END IF; RETURN NEW; END $$"));
    await db.execute(sql.raw("CREATE TRIGGER reject_assistant_review_test BEFORE INSERT ON activity_log FOR EACH ROW EXECUTE FUNCTION reject_assistant_review_test()"));
    try {expect((await confirm(f,p.handle)).status).toBe(500);const state=await counts(f);expect(state.issue.status).toBe("in_review");expect(state.decisions).toHaveLength(0);expect(state.comments).toHaveLength(0);expect(runtime.wakeup).not.toHaveBeenCalled();expect((await db.select().from(stewardInboxActionHandles).where(eq(stewardInboxActionHandles.token,p.handle)))[0].consumedAt).toBeNull();}
    finally {await db.execute(sql.raw("DROP TRIGGER reject_assistant_review_test ON activity_log; DROP FUNCTION reject_assistant_review_test()"));}
  });
  it("advertises and exercises the registered SDK MCP tools over isolated real HTTP",async()=>{
    const f=await fixture();const d=await grant(f);const http=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>http.once("listening",resolve));const port=(http.address() as {port:number}).port;
    const mcp=createAgentDashServer({apiUrl:`http://127.0.0.1:${port}/api`,apiKey:f.assistant.Authorization.slice(7),companyId:null,agentId:null,runId:null});
    const consumer=new Client({name:"review-fixture",version:"1"});const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
    const unpack=(value:unknown)=>JSON.parse((value as {content:Array<{text:string}>}).content[0].text);
    try {await mcp.connect(serverTransport);await consumer.connect(clientTransport);const listed=await consumer.listTools();expect(listed.tools.map(t=>t.name)).toEqual(expect.arrayContaining(["review_inbox","review_pickup","review_propose","review_confirm"]));expect(listed.tools.find(t=>t.name==="review_confirm")?.description).toMatch(/explicit yes/);
      const inbox=unpack(await consumer.callTool({name:"review_inbox",arguments:{}}));expect(inbox.reviews[0].delegationId).toBe(d.id);
      const picked=unpack(await consumer.callTool({name:"review_pickup",arguments:{delegationId:d.id}}));
      const proposed=unpack(await consumer.callTool({name:"review_propose",arguments:{delegationId:d.id,outcome:"accept",note:"Synthetic fixture decision, no human approval inferred",snapshotDigest:picked.snapshot.digest}}));expect(proposed.readback.outcome).toBe("accept");expect((await counts(f)).decisions).toHaveLength(0);
      // Synthetic fixture driver supplies the exact prepared handle; this does
      // not assert that any live human conversation authorized a decision.
      expect(unpack(await consumer.callTool({name:"review_confirm",arguments:{token:proposed.handle}}))).toMatchObject({ok:true,status:"done"});
    } finally {await consumer.close();await mcp.close();await new Promise<void>(resolve=>http.close(()=>resolve()));}
  });
  it("uses the connect inbox entry point for exact review readback and confirmation",async()=>{
    const f=await fixture(),d=await grant(f);const http=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>http.once("listening",resolve));const port=(http.address() as {port:number}).port;
    const handle=createInboxMcpHandler({}, {readServer:()=>`http://127.0.0.1:${port}`,readToken:()=>f.assistant.Authorization.slice(7),owner:null});
    const call=async(name:string,args:Record<string,unknown>)=>{const response=await handle({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});return JSON.parse(response.result.content[0].text);};
    try {const inbox=await call("review_inbox",{});expect(inbox.reviews[0].delegationId).toBe(d.id);const picked=await call("review_pickup",{delegationId:d.id});const proposed=await call("review_propose",{delegationId:d.id,outcome:"accept",note:"Fixture checks the exact evidence",snapshotDigest:picked.snapshot.digest});expect(proposed.readback.outcome).toBe("accept");expect((await counts(f)).issue.status).toBe("in_review");expect(await call("review_confirm",{token:proposed.handle})).toMatchObject({ok:true,status:"done"});}
    finally {await new Promise<void>(resolve=>http.close(()=>resolve()));}
  });
});
