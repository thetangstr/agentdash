import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  activityLog, agentApiKeys, agents, authUsers, companies, companyMemberships, createDb,
  heartbeatRuns, issueComments, issueExecutionDecisions, issues,
} from '@paperclipai/db';
import { actorMiddleware } from '../middleware/auth.js';
import { errorHandler } from '../middleware/error-handler.js';
import { issueRoutes } from '../routes/issues.js';
import { hashBearerToken } from '../services/board-auth.js';
import type { StorageService } from '../storage/types.js';
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from './helpers/embedded-postgres.js';

const wakeup = vi.hoisted(() => vi.fn());

vi.mock('../services/live-events.js', () => ({ publishLiveEvent: vi.fn() }));
vi.mock('../services/heartbeat.js', () => ({
  heartbeatService: (db: ReturnType<typeof createDb>) => ({
    getRun: async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0] ?? null,
    getActiveRunForAgent: async () => null,
    cancelRun: vi.fn(async (id: string) => ({ id, status: 'cancelled' })),
    wakeup: wakeup.mockResolvedValue(null),
    reportRunActivity: vi.fn().mockResolvedValue(undefined),
  }),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

/**
 * An agent named as the reviewer of an issue's review stage sends the work back
 * to the executor (YARA-4, 2026-11-30). The supported call is the issue update
 * with a non-done status and a comment; it records the decision, reassigns the
 * issue to the stored return assignee and wakes that assignee. The deliverable
 * route `POST /issues/:id/request-changes` stays a board user's action, but it
 * must point the stage's own reviewer at the stage decision rather than tell it
 * that only a board user may return the work.
 */
describeEmbeddedPostgres('execution review stage: the named reviewer returns work to the executor', () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let server: Server | undefined;
  let base: string;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase('execution-stage-reviewer-return-');
    db = createDb(temp.connectionString);
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: 'authenticated' }));
    app.use('/api', issueRoutes(db, {} as StorageService));
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server!.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  }, 60_000);

  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await temp?.cleanup();
  });

  beforeEach(() => { wakeup.mockClear(); });

  async function agentWithKey(companyId: string, name: string) {
    const token = `pcp_agent_${randomUUID()}`;
    const [agent] = await db.insert(agents).values({ companyId, name }).returning();
    await db.insert(agentApiKeys).values({ companyId, agentId: agent.id, name, keyHash: hashBearerToken(token) });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: 'running' }).returning();
    return { agent, token, run };
  }

  async function call(method: string, url: string, token: string, body?: unknown, runId?: string) {
    return fetch(`${base}${url}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(runId ? { 'x-paperclip-run-id': runId } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Lena executes, Maya reviews; Lena submits, so the stage is pending with Maya. */
  async function fixture() {
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: 'Owner', email: `${userId}@test.invalid`, createdAt: new Date(), updatedAt: new Date() });
    const [company] = await db.insert(companies).values({ name: 'Yarda Growth test', issuePrefix: randomUUID().slice(0, 8) }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: 'user', principalId: userId, membershipRole: 'owner', status: 'active' });
    const lena = await agentWithKey(company.id, 'Lena');
    const maya = await agentWithKey(company.id, 'Maya');
    const theo = await agentWithKey(company.id, 'Theo');
    const [issue] = await db.insert(issues).values({
      companyId: company.id, title: 'Prepare one rights-safe proof point', status: 'in_progress',
      assigneeAgentId: lena.agent.id, createdByUserId: userId, checkoutRunId: lena.run.id, executionRunId: lena.run.id,
      executionPolicy: {
        mode: 'normal', commentRequired: true,
        stages: [{ id: randomUUID(), type: 'review', approvalsNeeded: 1, participants: [{ id: randomUUID(), type: 'agent', agentId: maya.agent.id, userId: null }] }],
      },
    }).returning();
    const submitted = await call('PATCH', `/issues/${issue.id}`, lena.token, { status: 'in_review', comment: 'Revision 1 is ready for review.' }, lena.run.id);
    expect(submitted.status).toBe(200);
    const [pending] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(pending).toMatchObject({ status: 'in_review', assigneeAgentId: maya.agent.id });
    expect(pending.executionState).toMatchObject({ status: 'pending', currentParticipant: { type: 'agent', agentId: maya.agent.id }, returnAssignee: { type: 'agent', agentId: lena.agent.id } });
    wakeup.mockClear();
    return { company, lena, maya, theo, issue };
  }

  async function unchanged(issueId: string, mayaId: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row).toMatchObject({ status: 'in_review', assigneeAgentId: mayaId });
    expect(row.executionState).toMatchObject({ status: 'pending' });
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
  }

  it('the named reviewer returns the work: decision and audit are recorded, the executor is reassigned and woken', async () => {
    const f = await fixture();
    const note = 'Changes requested: cite the published post and forbid a duplicate.';
    const res = await call('PATCH', `/issues/${f.issue.id}`, f.maya.token, { status: 'in_progress', comment: note }, f.maya.run.id);
    expect(res.status).toBe(200);

    const [row] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(row).toMatchObject({ status: 'in_progress', assigneeAgentId: f.lena.agent.id });
    expect(row.executionState).toMatchObject({ status: 'changes_requested', lastDecisionOutcome: 'changes_requested' });

    const decisions = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, f.issue.id));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ companyId: f.company.id, actorAgentId: f.maya.agent.id, outcome: 'changes_requested', body: note, createdByRunId: f.maya.run.id });

    const audit = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, f.issue.id), eq(activityLog.action, 'issue.updated'), eq(activityLog.agentId, f.maya.agent.id)));
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.some((a) => (a.details as Record<string, unknown>)?.status === 'in_progress')).toBe(true);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id));
    expect(comments.some((c) => c.body === note && c.authorAgentId === f.maya.agent.id)).toBe(true);

    // Assignee pickup: the executor is woken for the returned work.
    expect(wakeup).toHaveBeenCalledWith(f.lena.agent.id, expect.objectContaining({ reason: 'execution_changes_requested' }));
  });

  it('another agent of the same company cannot return the work, and nothing changes', async () => {
    const f = await fixture();
    const res = await call('PATCH', `/issues/${f.issue.id}`, f.theo.token, { status: 'in_progress', comment: 'Not my review.' }, f.theo.run.id);
    expect([403, 409, 422]).toContain(res.status);
    await unchanged(f.issue.id, f.maya.agent.id);
    expect(wakeup).not.toHaveBeenCalledWith(f.lena.agent.id, expect.anything());
  });

  it("an agent of another company cannot reach the issue, and nothing changes", async () => {
    const f = await fixture();
    const g = await fixture();
    const res = await call('PATCH', `/issues/${f.issue.id}`, g.maya.token, { status: 'in_progress', comment: 'Wrong tenant.' }, g.maya.run.id);
    expect([403, 404]).toContain(res.status);
    await unchanged(f.issue.id, f.maya.agent.id);
    const viaDeliverableRoute = await call('POST', `/issues/${f.issue.id}/request-changes`, g.maya.token, { note: 'Wrong tenant.' }, g.maya.run.id);
    expect([403, 404]).toContain(viaDeliverableRoute.status);
    await unchanged(f.issue.id, f.maya.agent.id);
  });

  it('the named reviewer calling the deliverable route is pointed at the stage decision, not told it needs a board user', async () => {
    const f = await fixture();
    const res = await call('POST', `/issues/${f.issue.id}/request-changes`, f.maya.token, { note: 'Please revise.' }, f.maya.run.id);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('use_execution_stage_decision');
    expect(body.error).not.toMatch(/board user/i);
    expect(body.howTo).toMatchObject({ method: 'PATCH', path: `/api/issues/${f.issue.id}`, body: { status: 'in_progress' } });
    await unchanged(f.issue.id, f.maya.agent.id);

    // Any other agent still gets the board-only refusal.
    const other = await call('POST', `/issues/${f.issue.id}/request-changes`, f.theo.token, { note: 'Please revise.' }, f.theo.run.id);
    expect(other.status).toBe(403);
    expect((await other.json()).error).toMatch(/board user/i);
    await unchanged(f.issue.id, f.maya.agent.id);
  });
});
