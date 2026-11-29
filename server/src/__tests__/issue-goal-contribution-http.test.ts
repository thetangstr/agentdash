import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgentDashServer } from "../../../packages/mcp-server/src/index.js";
import { createInboxMcpHandler } from "../../../packages/connect/src/inbox-mcp.mjs";
import { FEATURE_FLAG_KEYS } from "@paperclipai/shared";
import { featureFlagsService } from "../services/feature-flags.js";
import { bridgeRoutes } from "../routes/bridge.js";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { activityLog, issueWorkProducts, agents, bridgeEndpoints, authUsers, boardApiKeys, companies, companyMemberships, createDb, documentRevisions, documents, goals, issueDocuments, issues, projects, type Db } from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { goalRoutes } from "../routes/goals.js";
import { hashBearerToken } from "../services/board-auth.js";
import { goalContributionCriteriaDigest } from "../services/issue-goal-contribution.js";
import { workProductService } from "../services/work-products.js";
import type { StorageService } from "../storage/types.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/heartbeat.js", () => ({ heartbeatService: () => ({ wakeup: vi.fn(async () => null), cancelRun: vi.fn(), getActiveRunForAgent: async () => null, reportRunActivity: vi.fn() }) }));

describe("goal contribution through authenticated task and goal HTTP", () => {
  let db: Db, temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, server: Server, base: string;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("goal-contribution-http-"); db = createDb(temp.connectionString);
    const app = express(); app.use(express.json()); app.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
    app.use("/api", bridgeRoutes(db));
    app.use("/api", issueRoutes(db, {} as StorageService)); app.use("/api", goalRoutes(db)); app.use(errorHandler);
    server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  }, 60_000);
  afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); await db?.$client.end({ timeout: 0 }); await temp?.cleanup(); });
  async function person() {
    const id = randomUUID(), token = `pcp_board_${randomUUID()}`;
    await db.insert(authUsers).values({ id, name: "Internal fixture", email: `${id}@test.invalid`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(boardApiKeys).values({ userId: id, name: "Fixture only", keyHash: hashBearerToken(token), expiresAt: new Date(Date.now() + 600_000) });
    return { id, token };
  }
  async function fixture() {
    const owner = await person(), author = await person(), reader = await person();
    const [company, foreign] = await db.insert(companies).values(["Internal test", "Other company"].map(name => ({ name, issuePrefix: randomUUID().slice(0, 8) }))).returning();
    await db.insert(companyMemberships).values([{ companyId: company.id, principalType: "user", principalId: owner.id, membershipRole: "owner" }, { companyId: company.id, principalType: "user", principalId: reader.id, membershipRole: "member" }]);
    const [root] = await db.insert(goals).values({ companyId: company.id, title: "Company vision", level: "company", status: "active", metricDefinition: { currentValue: 2, target: 10, unit: "customers", source: "approved internal fixture" } }).returning();
    const [child, foreignGoal] = await db.insert(goals).values([{ companyId: company.id, title: "Reduce onboarding friction", level: "team", parentId: root.id }, { companyId: foreign.id, title: "Private other goal", level: "company" }]).returning();
    return { company, foreign, root, child, foreignGoal, owner, author, reader };
  }
  const request = (token: string, path: string, method = "GET", body?: unknown) => fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const dod = { summary: "A tested onboarding brief", criteria: [{ id: "c1", text: "The brief covers the first successful session", done: false }] };
  async function task(f: Awaited<ReturnType<typeof fixture>>, extra: Record<string, unknown> = {}) {
    const r = await request(f.owner.token, `/companies/${f.company.id}/issues`, "POST", { title: "Improve first session", status: "in_review", goalId: f.child.id, goalContribution: { mode: "linked", rationale: "Remove the first-session abandonment step" }, definitionOfDone: dod, ...extra });
    expect(r.status, await r.clone().text()).toBe(201); return r.json();
  }
  async function document(f: Awaited<ReturnType<typeof fixture>>, issueId: string, key = "result") {
    const revisionId = randomUUID();
    const [doc] = await db.insert(documents).values({ companyId: f.company.id, title: "Verified brief", latestBody: "Internal fixture body", latestRevisionId: revisionId, createdByUserId: f.author.id, updatedByUserId: f.author.id }).returning();
    await db.insert(documentRevisions).values({ id: revisionId, companyId: f.company.id, documentId: doc.id, revisionNumber: 1, body: doc.latestBody, createdByUserId: f.author.id });
    await db.insert(issueDocuments).values({ companyId: f.company.id, issueId, documentId: doc.id, key });
    await workProductService(db).createForIssue(issueId, f.company.id, { type: "document", provider: "paperclip", title: "Verified brief", status: "ready_for_review", reviewState: "needs_board_review", metadata: { documentKey: key } });
    return doc;
  }
  it("preserves legacy clients and deliberate unlinked work without an inferred claim", async () => {
    const f = await fixture();
    const legacy = await task(f, { goalContribution: undefined, goalId: undefined, status: "backlog" });
    const unlinked = await task(f, { goalContribution: { mode: "unlinked", rationale: "Internal incident outside the goal tree" }, goalId: null, status: "backlog" });
    expect(legacy.goalId).toBe(f.root.id); expect(unlinked.goalId).toBeNull();
    const c = await (await request(f.owner.token, `/issues/${legacy.id}/goal-contribution`)).json(); expect(c.linkage).toBe("legacy"); expect(c.completion.state).toBe("unknown");
    expect((await request(f.owner.token, `/issues/${unlinked.id}`, "PATCH", { title: "Still unlinked" })).status).toBe(200);
    expect((await db.select().from(issues).where(eq(issues.id, unlinked.id)))[0].goalId).toBeNull();
  });
  it("accepts exact independent document evidence, rolls unique contributions through ancestors, and invalidates on reopen", async () => {
    const f = await fixture(), i = await task(f); const doc = await document(f, i.id);
    const accepted = await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "done", acceptedDocumentRevisions: { result: 1 } });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const context = await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json();
    expect(context.goalPath.map((g: { id: string }) => g.id)).toEqual([f.child.id, f.root.id]);
    expect(context.criteria).toHaveLength(1); expect(context.completion.state).toBe("verified");
    expect(context.completion.evidence[0]).toMatchObject({ revisionId: doc.latestRevisionId, reviewerUserId: f.owner.id });
    const rollup = await (await request(f.owner.token, `/goals/${f.root.id}/contributions`)).json();
    expect(rollup).toMatchObject({ linkedTasks: 1, verifiedContributions: 1, businessOutcome: { metricDefinition: { currentValue: 2 } } });
    await db.update(documents).set({ latestBody: "Unbound mutable head" }).where(eq(documents.id, doc.id));
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
    await db.update(documents).set({ latestBody: doc.latestBody }).where(eq(documents.id, doc.id));
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "todo" })).status).toBe(200);
    const reopened = await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json(); expect(reopened.completion.state).toBe("unknown");
  });
  it("keeps completion unknown when required criteria or document heads change after acceptance", async () => {
    const f = await fixture(), i = await task(f), doc = await document(f, i.id);
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "done", acceptedDocumentRevisions: { result: 1 } })).status).toBe(200);
    const changed = { ...dod, criteria: [...dod.criteria, { id: "c2", text: "A second required check", done: false }] };
    await db.update(issues).set({ definitionOfDone: changed }).where(eq(issues.id, i.id));
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
    await db.update(issues).set({ definitionOfDone: dod }).where(eq(issues.id, i.id));
    await db.update(documents).set({ latestRevisionId: randomUUID(), latestRevisionNumber: 2 }).where(eq(documents.id, doc.id));
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
  });

  it("withdraws manual completion proof when a new submitted document was not in the accepted closure", async () => {
    const f = await fixture(), i = await task(f); await document(f, i.id);
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "done", acceptedDocumentRevisions: { result: 1 } })).status).toBe(200);
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("verified");
    const second = await document(f, i.id, "new-result");
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
    expect((await (await request(f.owner.token, `/goals/${f.root.id}/contributions`)).json()).verifiedContributions).toBe(0);
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "in_review" })).status).toBe(200);
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "done", acceptedDocumentRevisions: { result: 1, "new-result": 1 } })).status).toBe(200);
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("verified");
    expect((await (await request(f.owner.token, `/goals/${f.root.id}/contributions`)).json()).verifiedContributions).toBe(1);
    const nextRevision = randomUUID();
    await db.insert(documentRevisions).values({ id: nextRevision, companyId: f.company.id, documentId: second.id, revisionNumber: 2, body: "Revised second document", createdByUserId: f.author.id });
    await db.update(documents).set({ latestRevisionId: nextRevision, latestRevisionNumber: 2, latestBody: "Revised second document" }).where(eq(documents.id, second.id));
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
  });

  it("keeps legacy partial product approvals and mixed unsupported closures unknown", async () => {
    const f = await fixture(), i = await task(f); await document(f, i.id);
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "done", acceptedDocumentRevisions: { result: 1 } })).status).toBe(200);
    const closure = (await db.select().from(activityLog).where(and(eq(activityLog.entityId, i.id), eq(activityLog.action, "issue.completion_accepted"))))[0];
    expect((closure.details as any).completionReview.documents[0]).toMatchObject({ documentKey: "result", revisionNumber: 1, revisionCreator: { userId: f.author.id } });
    // Old per-product acceptance audits/metadata lack one bound whole closure.
    await db.delete(activityLog).where(eq(activityLog.id, closure.id));
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "in_review" })).status).toBe(200);
    await workProductService(db).createForIssue(i.id, f.company.id, { type: "artifact", provider: "fixture", title: "Unsupported evidence", status: "ready_for_review", metadata: { documentKey: "result" } });
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "done", acceptedDocumentRevisions: { result: 1 } })).status).toBe(200);
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
  });

  it("does not let an ordinary artifact author redirect a manual acceptance to a never-reviewed document", async () => {
    const f = await fixture(), i = await task(f); await document(f, i.id);
    await db.insert(companyMemberships).values({ companyId: f.company.id, principalType: "user", principalId: f.author.id, membershipRole: "member" });
    const unseen = await document(f, i.id, "never-reviewed");
    const products = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, i.id));
    const original = products.find(p => (p.metadata as any).documentKey === "result")!;
    const draft = products.find(p => (p.metadata as any).documentKey === "never-reviewed")!;
    await db.update(issueWorkProducts).set({ status: "draft" }).where(eq(issueWorkProducts.id, draft.id));
    expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "done", acceptedDocumentRevisions: { result: 1 } })).status).toBe(200);
    const [accepted] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, original.id));
    const metadata = accepted.metadata as any;
    const forged = await request(f.author.token, `/work-products/${original.id}`, "PATCH", { metadata: { ...metadata, documentKey: "never-reviewed", acceptance: { ...metadata.acceptance, acceptedRevisionId: unseen.latestRevisionId } } });
    expect(forged.status, await forged.clone().text()).toBe(200);
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
    expect((await (await request(f.owner.token, `/goals/${f.root.id}/contributions`)).json()).verifiedContributions).toBe(0);
  });

  it("consumes optional scoped assistant review audit without a second manual product acceptance and preserves approval gates", async () => {
    const f = await fixture(), i = await task(f), doc = await document(f, i.id);
    const [producingAgent] = await db.insert(agents).values({ companyId: f.company.id, name: "Distinct artifact writer", autonomy: "autonomous", accountableUserId: f.owner.id }).returning();
    await db.update(documents).set({ updatedByAgentId: producingAgent.id, updatedByUserId: null }).where(eq(documents.id, doc.id));
    await db.update(documentRevisions).set({ createdByAgentId: producingAgent.id, createdByUserId: null }).where(eq(documentRevisions.documentId, doc.id));
    const stageId = randomUUID(), roundId = randomUUID(), endpointId = randomUUID();
    const submitted = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, i.id));
    const review = { companyId: f.company.id, issueId: i.id, roundId, stageId, outcome: "accept", independent: true,
      criteriaDigest: goalContributionCriteriaDigest(dod), assistantPrincipal: { kind: "bridge_endpoint", id: endpointId }, delegatorUserId: f.owner.id,
      documents: [{ documentId: doc.id, documentKey: "result", revisionId: doc.latestRevisionId, revisionNumber: 1, sha256: createHash("sha256").update(doc.latestBody).digest("hex"), revisionCreator: { agentId: producingAgent.id, userId: null } }],
      workProductIds: submitted.map(p => p.id), humanJudgment: false };
    await db.update(issues).set({ executionPolicy: { mode: "normal", stages: [{ id: stageId, type: "review" }] }, executionState: { completedStageIds: [stageId] } }).where(eq(issues.id, i.id));
    await db.insert(activityLog).values({ companyId: f.company.id, entityType: "issue", entityId: i.id, action: "issue.assistant_reviewed", actorType: "user", actorId: f.owner.id, origin: "server", details: { review } });
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
    // Isolated projection fixture: combined native decision→approval→done behavior is independently exercised by the integration owner.
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, i.id));
    const current = await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json();
    expect(current.completion.state).toBe("verified"); expect(current.completion.evidence[0]).toMatchObject({ humanJudgment: false, sharedAccountability: true, reviewerPrincipal: { kind: "bridge_endpoint", id: endpointId }, delegatorUserId: f.owner.id });
    expect((await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, i.id)))[0].status).toBe("ready_for_review");
    const extra = await workProductService(db).createForIssue(i.id, f.company.id, { type: "document", provider: "paperclip", title: "Unbound new deliverable", status: "ready_for_review", reviewState: "needs_board_review", metadata: {} });
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.id, extra.id));
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("verified");
    await db.update(issueWorkProducts).set({ type: "artifact" }).where(eq(issueWorkProducts.id, submitted[0].id));
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
    await db.update(issueWorkProducts).set({ type: "document" }).where(eq(issueWorkProducts.id, submitted[0].id));
    await db.update(issues).set({ definitionOfDone: { ...dod, criteria: [...dod.criteria, { id: "extra", text: "Additional required scope", done: false }] } }).where(eq(issues.id, i.id));
    expect((await (await request(f.owner.token, `/issues/${i.id}/goal-contribution`)).json()).completion.state).toBe("unknown");
  });

  it("rejects foreign links and relinking without renewed rationale", async () => {
    const f = await fixture(), i = await task(f);
    for (const body of [{ goalId: f.foreignGoal.id, goalContribution: { mode: "linked", rationale: "Invalid tenant" } }, { goalId: f.root.id }]) {
      expect([404, 422]).toContain((await request(f.owner.token, `/issues/${i.id}`, "PATCH", body)).status);
    }
    const rejected = await request(f.owner.token, `/companies/${f.company.id}/issues`, "POST", { title: "Refuse private", goalId: f.foreignGoal.id, goalContribution: { mode: "linked", rationale: "Invalid" } }); expect(rejected.status).toBe(404);
    expect((await db.select().from(issues).where(and(eq(issues.companyId, f.company.id), eq(issues.id, i.id))))[0].goalId).toBe(f.child.id);
  });
  it("preserves exact goal and criteria through registered MCP propose, readback and single-use confirmation", async () => {
    const f = await fixture();
    const [agent] = await db.insert(agents).values({ companyId: f.company.id, name: "Internal builder" }).returning();
    const token = randomUUID();
    await db.insert(bridgeEndpoints).values({ companyId: f.company.id, userId: f.owner.id, label: "Internal endpoint", tokenHash: createHash("sha256").update(token).digest("hex"), capabilities: ["bridge:inbox"], enrolledAt: new Date() });
    const server = createAgentDashServer({ apiUrl: base, apiKey: token, companyId: null, agentId: null, runId: null });
    const consumer = new Client({ name: "goal-contribution-isolated-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const unpack = (r: { content?: unknown }) => JSON.parse((r.content as Array<{ type: string; text: string }>).find(c => c.type === "text")!.text);
    try {
      await server.connect(serverTransport); await consumer.connect(clientTransport);
      const listed = unpack(await consumer.callTool({ name: "inbox_agents", arguments: {} }));
      expect(listed.goals.some((g: { id: string }) => g.id === f.child.id)).toBe(true);
      const proposed = unpack(await consumer.callTool({ name: "inbox_propose", arguments: { kind: "assign_work", items: [{ agent: agent.name, work: "Improve activation", goalId: f.child.id, goalContribution: { mode: "linked", rationale: "Reduce onboarding friction" }, acceptanceCriteria: ["A customer can complete onboarding"] }] } }));
      expect(proposed.ok).toBe(true); expect(proposed.readback.join(" ")).toContain(f.child.id); expect(proposed.readback.join(" ")).toContain("Reduce onboarding friction"); expect(proposed.readback.join(" ")).toContain("A customer can complete onboarding");
      expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(0);
      const confirmed = unpack(await consumer.callTool({ name: "inbox_confirm", arguments: { token: proposed.handle } })); expect(confirmed.ok).toBe(true);
      const rows = await db.select().from(issues).where(eq(issues.companyId, f.company.id)); expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ goalId: f.child.id, goalContribution: { mode: "linked", rationale: "Reduce onboarding friction" }, definitionOfDone: { criteria: [{ text: "A customer can complete onboarding" }] } });
      const replay = unpack(await consumer.callTool({ name: "inbox_confirm", arguments: { token: proposed.handle } })); expect(replay.ok).toBe(false);
      const stale = unpack(await consumer.callTool({ name: "inbox_propose", arguments: { kind: "assign_work", items: [{ agent: agent.name, work: "Second activation change", goalId: f.child.id, goalContribution: { mode: "linked", rationale: "Re-check friction" }, acceptanceCriteria: ["A measurable check is recorded"] }] } }));
      await db.update(goals).set({ title: "Changed after readback" }).where(eq(goals.id, f.child.id));
      const refused = unpack(await consumer.callTool({ name: "inbox_confirm", arguments: { token: stale.handle } })); expect(refused.ok).toBe(false);

      expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(1);
    } finally { await consumer.close(); await server.close(); }
  });

  it("uses the installed connector MCP registration for explicit goal assignment and work_read", async () => {
    const f = await fixture();
    const [agent] = await db.insert(agents).values({ companyId: f.company.id, name: "Connector builder", autonomy: "autonomous", accountableUserId: f.owner.id }).returning();
    await featureFlagsService(db).set(f.company.id, FEATURE_FLAG_KEYS.COWORKER_BRIDGE, true);
    const token = randomUUID();
    await db.insert(bridgeEndpoints).values({ companyId: f.company.id, userId: f.owner.id, label: "Connector test", tokenHash: createHash("sha256").update(token).digest("hex"), capabilities: ["bridge:inbox", "bridge:work"], enrolledAt: new Date() });
    const handle = createInboxMcpHandler({}, { readServer: () => base.replace(/\/api$/, ""), readToken: () => token, owner: { name: "Internal reviewer" }, version: "test" });
    const consumer = new Client({ name: "native-connector-real-http", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.onmessage = async message => { const response = await handle(message); if (response) await serverTransport.send(response); };
    await serverTransport.start(); await consumer.connect(clientTransport);
    const unpack = (r: { content?: unknown }) => JSON.parse((r.content as Array<{ type: string; text: string }>).find(c => c.type === "text")!.text);
    try {
      const listed = await consumer.listTools();
      const schema = listed.tools.find(t => t.name === "inbox_propose")!.inputSchema as any;
      expect(schema.properties.items.items.properties).toHaveProperty("goalContribution");
      const proposed = unpack(await consumer.callTool({ name: "inbox_propose", arguments: { kind: "assign_work", items: [{ agent: agent.name, work: "Activation fix", goalId: f.child.id, goalContribution: { mode: "linked", rationale: "Remove signup friction" }, acceptanceCriteria: ["One end-to-end onboarding succeeds"] }] } }));
      expect(proposed.ok).toBe(true); expect(proposed.readback.join(" ")).toContain("Remove signup friction");
      const accepted = unpack(await consumer.callTool({ name: "inbox_confirm", arguments: { token: proposed.handle } })); expect(accepted.ok).toBe(true);
      const [issue] = await db.select().from(issues).where(eq(issues.companyId, f.company.id));
      const read = unpack(await consumer.callTool({ name: "work_read", arguments: { issueId: issue.id } }));
      expect(read.ok).toBe(true); expect(read.issue.goalContribution).toMatchObject({ linkage: "linked", completion: { state: "unknown" } }); expect(read.issue.goalContribution.intent.rationale).toContain("Remove signup friction");
      expect(read.issue.goalContribution.goalPath.map((g: { id: string }) => g.id)).toEqual([f.child.id, f.root.id]);
    } finally { await consumer.close(); await serverTransport.close(); }
  });

  it("excludes restricted task counts and content from another company member's goal rollup", async () => {
    const f = await fixture();
    const [project] = await db.insert(projects).values({ companyId: f.company.id, name: "Private", visibility: "restricted", createdByUserId: f.owner.id }).returning();
    const i = await task(f, { projectId: project.id });
    expect((await request(f.reader.token, `/issues/${i.id}/goal-contribution`)).status).toBe(404);
    const r = await request(f.reader.token, `/goals/${f.root.id}/contributions`); expect(r.status, await r.clone().text()).toBe(200);
    expect(await r.json()).toMatchObject({ linkedTasks: 0, verifiedContributions: 0 });
  });

  it("batches current proof reads when completed descendants and document history grow", async () => {
    const f = await fixture();
    async function completed() {
      const i = await task(f), doc = await document(f, i.id);
      expect((await request(f.owner.token, `/issues/${i.id}`, "PATCH", { status: "done", acceptedDocumentRevisions: { result: 1 } })).status).toBe(200);
      return { i, doc };
    }
    const first = await completed();
    const selects = vi.spyOn(db, "select");
    const read = () => request(f.owner.token, `/goals/${f.root.id}/contributions`);
    try {
      selects.mockClear(); expect((await (await read()).json()).verifiedContributions).toBe(1);
      const oneTaskQueries = selects.mock.calls.length;
      for (let n = 0; n < 3; n++) await completed();
      await db.insert(documentRevisions).values(Array.from({ length: 40 }, (_, n) => ({ companyId: f.company.id,
        documentId: first.doc.id, revisionNumber: n + 2, body: "Historical body without current proof", createdByUserId: f.author.id })));
      selects.mockClear(); expect((await (await read()).json()).verifiedContributions).toBe(4);
      expect(selects.mock.calls.length).toBe(oneTaskQueries);
    } finally { selects.mockRestore(); }
  });
});
