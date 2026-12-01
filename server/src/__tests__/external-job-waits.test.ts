import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  activityLog, agentApiKeys, agentWakeupRequests, agents, authUsers, boardApiKeys, companies, companyMemberships,
  createDb, externalJobWaits, heartbeatRuns, issueComments, issueRelations, issues,
} from '@paperclipai/db';
import { actorMiddleware } from '../middleware/auth.js';
import { errorHandler } from '../middleware/error-handler.js';
import { externalJobWaitRoutes } from '../routes/external-job-waits.js';
import { hashBearerToken } from '../services/board-auth.js';
import { heartbeatService } from '../services/heartbeat.ts';
import { externalJobWaitService, externalJobWakeIdempotencyKey, STALE_DISPATCH_MS } from '../services/external-job-waits.js';
import { pollLaunchStudioReceipts, type LaunchStudioReceiptsConfig } from '../services/launch-studio-receipts.js';
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from './helpers/embedded-postgres.js';

vi.mock('../services/live-events.js', () => ({ publishLiveEvent: vi.fn() }));
vi.mock('../adapters/index.ts', async () => {
  const actual = await vi.importActual<typeof import('../adapters/index.ts')>('../adapters/index.ts');
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: vi.fn() })) };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const SLUG = 'yarda-growth-facebook-site-walk';
const BEARER = `studio-test-${randomUUID()}`;

/** A Studio job id: UTC launch timestamp, stage, suffix. */
function jobId(at: Date, stage: string, suffix: string) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}-${stage}-${suffix}`;
}

type Receipt = { id: string; stage: string; state: string; endedAt: string | null; revision: string | null; handoff?: string };

/**
 * Fake Launch Studio MCP endpoint with thetangstr/video_maker#2's get_status:
 * jobReceipts newest id first, 10 a page, exclusive `receipts_before` cursor.
 * (`handoff` on a receipt models a job system that echoes the wait's code.)
 */
function fakeStudio() {
  const projects = new Map<string, Receipt[]>();
  const calls: Array<{ slug: string; before?: string }> = [];
  let down = false;
  const app = express();
  app.use(express.json());
  app.post('/mcp', (req, res) => {
    if (req.headers.authorization !== `Bearer ${BEARER}`) return res.status(401).end();
    if (down) return res.status(503).end();
    const msg = req.body as { id?: number; method: string; params?: { name: string; arguments: { slug: string; receipts_before?: string } } };
    res.setHeader('mcp-session-id', 'session-1');
    if (msg.method === 'initialize') return res.json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'studio' } } });
    if (msg.method === 'notifications/initialized') return res.status(202).end();
    if (msg.method === 'tools/call' && msg.params?.name === 'get_status') {
      const { slug, receipts_before: before } = msg.params.arguments;
      calls.push({ slug, before });
      const finished = (projects.get(slug) ?? []).filter((r) => !before || r.id < before).sort((a, b) => (a.id < b.id ? 1 : -1));
      const page = finished.slice(0, 10);
      const data = { slug, current: 'sketches', jobReceipts: page, nextReceiptCursor: finished.length > page.length ? page.at(-1)!.id : null };
      return res.json({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
    }
    return res.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported' } });
  });
  return { app, projects, calls, setDown: (value: boolean) => { down = value; } };
}

describeEmbeddedPostgres('external job waits: a Studio job finished by an operator hands the issue back to its waiting assignee', () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let api: Server | undefined;
  let studioServer: Server | undefined;
  let base: string;
  let studio: ReturnType<typeof fakeStudio>;
  let config: LaunchStudioReceiptsConfig;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const companyConfig: Record<string, { slugPrefix: string }> = {};

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase('external-job-waits-');
    db = createDb(temp.connectionString);
    heartbeat = heartbeatService(db, { autoDispatchQueuedRuns: false });
    studio = fakeStudio();
    studioServer = studio.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => studioServer!.once('listening', resolve));
    const dir = mkdtempSync(join(tmpdir(), 'studio-bearer-'));
    writeFileSync(join(dir, 'bearer'), `${BEARER}\n`);
    config = {
      url: `http://127.0.0.1:${(studioServer.address() as { port: number }).port}/mcp`,
      bearerFile: join(dir, 'bearer'),
      companies: companyConfig,
      intervalSec: 60,
    };
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: 'authenticated' }));
    app.use('/api', externalJobWaitRoutes(db, { launchStudio: config, heartbeat }));
    app.use(errorHandler);
    api = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => api!.once('listening', resolve));
    base = `http://127.0.0.1:${(api.address() as { port: number }).port}/api`;
  }, 60_000);

  afterAll(async () => {
    if (api) await new Promise<void>((resolve) => api!.close(() => resolve()));
    if (studioServer) await new Promise<void>((resolve) => studioServer!.close(() => resolve()));
    await temp?.cleanup();
  });

  beforeEach(() => {
    studio.projects.clear();
    studio.calls.length = 0;
    studio.setDown(false);
  });
  afterEach(() => { vi.useRealTimers(); });

  async function call(method: string, url: string, token: string, body?: unknown, runId?: string) {
    return fetch(`${base}${url}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(runId ? { 'x-paperclip-run-id': runId } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function agentWithKey(companyId: string, name: string, runStartedAt: Date, maxDailyTokens?: number) {
    const token = `pcp_agent_${randomUUID()}`;
    const hb: Record<string, unknown> = { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 };
    if (maxDailyTokens !== undefined) hb.maxDailyTokens = maxDailyTokens;
    const [agent] = await db.insert(agents).values({
      companyId, name, status: 'active', adapterType: 'codex_local', adapterConfig: {}, runtimeConfig: { heartbeat: hb }, permissions: {},
    }).returning();
    await db.insert(agentApiKeys).values({ companyId, agentId: agent.id, name, keyHash: hashBearerToken(token) });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: 'succeeded', startedAt: runStartedAt, createdAt: runStartedAt }).returning();
    return { agent, token, run };
  }

  /** YARA-19's shape: Lena owns the Reel issue and parks it `blocked` after Studio's run_stage was refused. */
  async function fixture(opts: { slugPrefix?: string; maxDailyTokens?: number } = {}) {
    const runStart = new Date(Math.floor((Date.now() - 3 * 3600_000) / 1000) * 1000);
    const userId = randomUUID();
    const boardToken = `pcp_board_${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: 'Operator', email: `${userId}@test.invalid`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(boardApiKeys).values({ userId, name: 'k', keyHash: hashBearerToken(boardToken), expiresAt: new Date(Date.now() + 600_000) });
    const [company] = await db.insert(companies).values({ name: 'Yarda Growth test', issuePrefix: randomUUID().slice(0, 8), requireBoardApprovalForNewAgents: false }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: 'user', principalId: userId, membershipRole: 'owner', status: 'active' });
    companyConfig[company.id] = { slugPrefix: opts.slugPrefix ?? 'yarda-growth-' };
    const lena = await agentWithKey(company.id, 'Lena', runStart, opts.maxDailyTokens);
    const maya = await agentWithKey(company.id, 'Maya', runStart);
    const [issue] = await db.insert(issues).values({
      companyId: company.id, title: 'Produce the first Facebook Reel through Launch Studio MCP', status: 'blocked',
      assigneeAgentId: lena.agent.id, createdByUserId: userId,
    }).returning();
    return { company, lena, maya, issue, runStart, boardToken, userId };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  const waits = () => externalJobWaitService(db, { heartbeat });
  const poll = () => pollLaunchStudioReceipts({ config, waits: waits() });
  const at = (f: Fixture, minutes: number) => new Date(f.runStart.getTime() + minutes * 60_000);

  async function waitRow(id: string) {
    return (await db.select().from(externalJobWaits).where(eq(externalJobWaits.id, id)))[0]!;
  }
  async function wakeRequests(waitId: string) {
    return db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, externalJobWakeIdempotencyKey({ id: waitId })));
  }
  async function newRuns(f: Fixture, agent: 'lena' | 'maya' = 'lena') {
    const who = f[agent];
    return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, who.agent.id))).filter((r) => r.id !== who.run.id);
  }
  async function receiptComments(issueId: string) {
    return (await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).filter((c) => c.body.includes('job receipt (automatic)'));
  }
  async function register(f: Fixture, body: Record<string, unknown> = {}, who: 'lena' | 'maya' = 'lena', issueId = f.issue.id) {
    const res = await call('POST', `/issues/${issueId}/external-job-waits`, f[who].token, { provider: 'launch_studio', projectSlug: SLUG, stage: 'revise', ...body }, f[who].run.id);
    return { res, json: await res.json() as { wait: { id: string; handoffToken: string | null; jobId: string | null; status: string; notBefore: string } } };
  }
  async function operatorBinds(f: Fixture, waitId: string, job: string, issueId = f.issue.id) {
    return call('POST', `/issues/${issueId}/external-job-waits/${waitId}/bind`, f.boardToken, { jobId: job });
  }

  it('original incident, pre-job: Lena waits without a job id; the operator binds the job at dispatch; its receipt hands the issue back once', async () => {
    const f = await fixture();
    const reg = await register(f);
    expect(reg.res.status).toBe(201);
    expect(reg.json.wait).toMatchObject({ jobId: null, status: 'waiting', notBefore: f.runStart.toISOString() });
    expect(reg.json.wait.handoffToken).toMatch(/^jw_/);

    // The operator dispatches the revise and binds its id to Lena's wait. Not finished yet: nothing happens.
    const operatorJob = jobId(at(f, 30), 'revise', 'be2b');
    expect((await operatorBinds(f, reg.json.wait.id, operatorJob)).status).toBe(200);
    expect((await poll()).consumed).toBe(0);

    // It finishes; Studio lists it on page 2 behind newer jobs, after an earlier revise from before the wait.
    const newer = Array.from({ length: 11 }, (_, i) => ({ id: jobId(at(f, 40 + i), 'critique', `c${i}`), stage: 'critique', state: 'succeeded', endedAt: null, revision: null }));
    studio.projects.set(SLUG, [
      { id: jobId(at(f, -10), 'revise', '9f5a'), stage: 'revise', state: 'succeeded', endedAt: at(f, -8).toISOString(), revision: '8fa6dfb' },
      { id: operatorJob, stage: 'revise', state: 'succeeded', endedAt: at(f, 32).toISOString(), revision: '03d9040' },
      ...newer,
    ]);
    studio.calls.length = 0;
    expect((await poll()).consumed).toBe(1);
    expect(studio.calls.map((c) => c.before ?? null)).toEqual([null, newer[1]!.id]);

    const wait = await waitRow(reg.json.wait.id);
    expect(wait).toMatchObject({ status: 'matched', jobId: operatorJob, receiptState: 'succeeded', receiptRevision: '03d9040', wakeStatus: 'queued' });
    const comments = await receiptComments(f.issue.id);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain(operatorJob);
    expect(comments[0]!.body).toContain('03d9040');
    expect(comments[0]!.body).toContain('not a review or an approval');
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.issue.id), eq(activityLog.action, 'issue.external_job_receipt')));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'system', actorId: 'launch_studio:get_status' });

    const wakes = await wakeRequests(wait.id);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ agentId: f.lena.agent.id, reason: 'external_job_completed' });
    const pickups = await newRuns(f);
    expect(pickups).toHaveLength(1);
    expect(pickups[0]!.id).toBe(wakes[0]!.runId);
    expect((pickups[0]!.contextSnapshot as Record<string, unknown>).issueId).toBe(f.issue.id);

    // Replay and restart change nothing.
    expect((await poll()).consumed).toBe(0);
    await waits().dispatchPendingWakes();
    expect(await wakeRequests(wait.id)).toHaveLength(1);
    expect(await newRuns(f)).toHaveLength(1);
    expect(await receiptComments(f.issue.id)).toHaveLength(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(issue!.status).toBe('blocked');
    // A consumed wait is not reused: registering again opens a new one.
    const again = await register(f);
    expect(again.res.status).toBe(201);
    expect(again.json.wait.id).not.toBe(wait.id);
  });

  it('replays the real YARA-19 record: bound to be2b (03d9040) it is consumed by be2b; the earlier 9f5a revise cannot be bound', async () => {
    const f = await fixture();
    // Lena's refused run 7c60db0e started 2026-12-01T06:20:08.879Z; she parked YARA-19 at 06:22:15Z.
    const registered = await waits().registerWait({
      companyId: f.company.id, issueId: f.issue.id,
      wait: { provider: 'launch_studio', projectSlug: SLUG, stage: 'revise', jobId: null, notBefore: new Date('2026-12-01T06:20:08.879Z') },
      actor: { type: 'agent', id: f.lena.agent.id },
    });
    const actor = { type: 'user' as const, id: f.userId };
    await expect(waits().bindJob({ companyId: f.company.id, issueId: f.issue.id, waitId: registered.wait.id, jobId: '20261201-061140-revise-9f5a', actor }))
      .rejects.toThrow(/launched before this wait opened/);
    await waits().bindJob({ companyId: f.company.id, issueId: f.issue.id, waitId: registered.wait.id, jobId: '20261201-162621-revise-be2b', actor });
    // The project's actual Studio job history (from its .studio/jobs records).
    studio.projects.set(SLUG, [
      { id: '20261201-052026-capture-72ad', stage: 'capture', state: 'succeeded', endedAt: '2026-12-01T05:21:32.707Z', revision: '96723bf' },
      { id: '20261201-052144-research-41b0', stage: 'research', state: 'succeeded', endedAt: '2026-12-01T05:24:42.470Z', revision: 'e500d2b' },
      { id: '20261201-052525-storyline-7ca7', stage: 'storyline', state: 'succeeded', endedAt: '2026-12-01T05:28:38.188Z', revision: '4f770ec' },
      { id: '20261201-052903-critique-a11e', stage: 'critique', state: 'succeeded', endedAt: '2026-12-01T05:31:19.908Z', revision: '84f8c11' },
      { id: '20261201-061140-revise-9f5a', stage: 'revise', state: 'succeeded', endedAt: '2026-12-01T06:14:30.568Z', revision: '8fa6dfb' },
      { id: '20261201-162621-revise-be2b', stage: 'revise', state: 'succeeded', endedAt: '2026-12-01T16:27:59.548Z', revision: '03d9040' },
    ]);
    await poll();
    expect(await waitRow(registered.wait.id)).toMatchObject({ status: 'matched', jobId: '20261201-162621-revise-be2b', receiptRevision: '03d9040', wakeStatus: 'queued' });
    expect(await wakeRequests(registered.wait.id)).toHaveLength(1);
    expect(await receiptComments(f.issue.id)).toHaveLength(1);
  });

  it('fails closed on timing: one wait and an unrelated operator revise launched after it is not consumed', async () => {
    const f = await fixture();
    const reg = await register(f);
    studio.projects.set(SLUG, [{ id: jobId(at(f, 30), 'revise', 'unrelated'), stage: 'revise', state: 'succeeded', endedAt: null, revision: 'aaaaaaa' }]);
    expect((await poll()).consumed).toBe(0);
    expect(await waitRow(reg.json.wait.id)).toMatchObject({ status: 'waiting', jobId: null, wakeStatus: null });
    expect(await receiptComments(f.issue.id)).toHaveLength(0);
    expect(await newRuns(f)).toHaveLength(0);
  });

  it('two same-project revise waits plus a third unrelated operator revision: nothing by timing; each wait takes only its exact job', async () => {
    const f = await fixture();
    const [second] = await db.insert(issues).values({ companyId: f.company.id, title: 'Second Reel cut', status: 'blocked', assigneeAgentId: f.maya.agent.id }).returning();
    const a = await register(f);
    const b = await register(f, {}, 'maya', second!.id);
    expect(a.json.wait.id).not.toBe(b.json.wait.id);
    const jobA = jobId(at(f, 20), 'revise', 'forA');
    const jobB = jobId(at(f, 25), 'revise', 'forB');
    const jobC = jobId(at(f, 22), 'revise', 'unrelated');
    // All three finished; none carries a correlation yet: nothing is consumed.
    studio.projects.set(SLUG, [
      { id: jobA, stage: 'revise', state: 'succeeded', endedAt: null, revision: '1111111' },
      { id: jobB, stage: 'revise', state: 'succeeded', endedAt: null, revision: '2222222' },
      { id: jobC, stage: 'revise', state: 'succeeded', endedAt: null, revision: '3333333' },
    ]);
    expect((await poll()).consumed).toBe(0);
    // A's job echoes A's private hand-off code; the operator binds B's job to B.
    studio.projects.get(SLUG)![0]!.handoff = a.json.wait.handoffToken!;
    expect((await operatorBinds(f, b.json.wait.id, jobB, second!.id)).status).toBe(200);
    // The unrelated job cannot be bound to A afterwards either (A is consumed first by its echo).
    expect((await poll()).consumed).toBe(2);
    expect(await waitRow(a.json.wait.id)).toMatchObject({ status: 'matched', jobId: jobA, receiptRevision: '1111111' });
    expect(await waitRow(b.json.wait.id)).toMatchObject({ status: 'matched', jobId: jobB, receiptRevision: '2222222' });
    const boundJobs = (await db.select().from(externalJobWaits).where(eq(externalJobWaits.companyId, f.company.id))).map((w) => w.jobId);
    expect(boundJobs).not.toContain(jobC);
    expect(await newRuns(f, 'lena')).toHaveLength(1);
    expect(await newRuns(f, 'maya')).toHaveLength(1);
    // A job already consumed cannot be bound again; a hand-off code is one-use.
    const c = await register(f);
    expect((await operatorBinds(f, c.json.wait.id, jobB)).status).toBe(409);
    expect(c.json.wait.handoffToken).not.toBe(a.json.wait.handoffToken);
  });

  it('reversed order: a job that finished before the wait existed is consumed once the wait names it, at registration or by a later bind', async () => {
    const f = await fixture();
    const early = jobId(at(f, 5), 'revise', 'early');
    const later = jobId(at(f, 6), 'storyline', 'late');
    studio.projects.set(SLUG, [
      { id: early, stage: 'revise', state: 'succeeded', endedAt: at(f, 6).toISOString(), revision: 'bbbbbbb' },
      { id: later, stage: 'storyline', state: 'succeeded', endedAt: at(f, 7).toISOString(), revision: 'ccccccc' },
    ]);
    const named = await register(f, { jobId: early });
    expect(named.res.status).toBe(201);
    const bound = await register(f, { stage: 'storyline' });
    await poll();
    expect(await waitRow(named.json.wait.id)).toMatchObject({ status: 'matched', jobId: early });
    expect(await waitRow(bound.json.wait.id)).toMatchObject({ status: 'waiting' });
    expect((await operatorBinds(f, bound.json.wait.id, later)).status).toBe(200);
    await poll();
    expect(await waitRow(bound.json.wait.id)).toMatchObject({ status: 'matched', jobId: later });
  });

  it('a registration replay returns the same one-use wait, and two concurrent reads consume it once', async () => {
    const f = await fixture();
    const a = await register(f);
    const b = await register(f);
    expect(a.res.status).toBe(201);
    expect(b.res.status).toBe(200);
    expect(b.json.wait.id).toBe(a.json.wait.id);
    const job = jobId(at(f, 1), 'revise', 'r1');
    await operatorBinds(f, a.json.wait.id, job);
    studio.projects.set(SLUG, [{ id: job, stage: 'revise', state: 'succeeded', endedAt: null, revision: 'ccccccc' }]);
    const [p1, p2] = await Promise.all([poll(), poll()]);
    expect(p1.consumed + p2.consumed).toBe(1);
    expect(await wakeRequests(a.json.wait.id)).toHaveLength(1);
    expect(await receiptComments(f.issue.id)).toHaveLength(1);
  });

  it('a failed job also ends the wait: the receipt says failed and the assignee is woken', async () => {
    const f = await fixture();
    const job = jobId(at(f, 1), 'revise', 'f1');
    const reg = await register(f, { jobId: job });
    studio.projects.set(SLUG, [{ id: job, stage: 'revise', state: 'failed', endedAt: null, revision: null }]);
    await poll();
    expect(await waitRow(reg.json.wait.id)).toMatchObject({ status: 'matched', receiptState: 'failed', wakeStatus: 'queued' });
    expect((await receiptComments(f.issue.id))[0]!.body).toContain('**failed**');
  });

  it('missed notice and restart: Studio down, then a wake that died mid-dispatch, are both finished later without a second wake', async () => {
    const f = await fixture();
    const job = jobId(at(f, 1), 'revise', 'm1');
    const reg = await register(f, { jobId: job });
    studio.projects.set(SLUG, [{ id: job, stage: 'revise', state: 'succeeded', endedAt: null, revision: 'ddddddd' }]);
    studio.setDown(true);
    await poll();
    expect(await waitRow(reg.json.wait.id)).toMatchObject({ status: 'waiting' });
    expect((await waitRow(reg.json.wait.id)).lastPollError).toBe('studio_http_503');
    studio.setDown(false);

    const dying = externalJobWaitService(db, { heartbeat: { wakeup: async () => { throw new Error('process exited'); } } });
    await pollLaunchStudioReceipts({ config, waits: dying });
    expect(await waitRow(reg.json.wait.id)).toMatchObject({ status: 'matched', wakeStatus: 'pending' });
    expect(await wakeRequests(reg.json.wait.id)).toHaveLength(0);

    await poll(); // restart: the start-up pass finishes it
    expect(await wakeRequests(reg.json.wait.id)).toHaveLength(1);

    await db.update(externalJobWaits).set({ wakeStatus: 'dispatching', wakeAttemptedAt: new Date(Date.now() - STALE_DISPATCH_MS - 1000) }).where(eq(externalJobWaits.id, reg.json.wait.id));
    await waits().dispatchPendingWakes();
    expect((await waitRow(reg.json.wait.id)).wakeStatus).toBe('queued');
    expect(await wakeRequests(reg.json.wait.id)).toHaveLength(1);
    expect(await newRuns(f)).toHaveLength(1);
  });

  it("token ceiling (Lena at 5.2M of 5M): the wake is deferred to the ceiling's reset with its real reason, then picked up once after reset across a restart", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
    const f = await fixture({ maxDailyTokens: 5_000_000 });
    // Today's metered spend: 5.2M.
    await db.insert(heartbeatRuns).values({
      companyId: f.company.id, agentId: f.lena.agent.id, invocationSource: 'automation', triggerDetail: 'system', status: 'succeeded',
      resultJson: { runFacts: { meteringStatus: 'metered', inputTokens: 5_200_000, cachedInputTokens: null, outputTokens: 0, outcome: 'progress', wakeReason: 'comment' } },
      createdAt: new Date('2026-12-02T19:00:00.000Z'), startedAt: new Date('2026-12-02T19:00:00.000Z'), finishedAt: new Date('2026-12-02T19:30:00.000Z'),
    });
    const job = jobId(at(f, 30), 'revise', 'cap1');
    const reg = await register(f, { jobId: job });
    studio.projects.set(SLUG, [{ id: job, stage: 'revise', state: 'succeeded', endedAt: null, revision: '03d9040' }]);
    await poll();

    let wait = await waitRow(reg.json.wait.id);
    expect(wait).toMatchObject({ status: 'matched', wakeStatus: 'deferred', wakeReason: 'token_ceiling' });
    expect(wait.wakeNotBefore?.toISOString()).toBe('2026-12-03T00:00:00.000Z');
    expect(await receiptComments(f.issue.id)).toHaveLength(1);
    const skipped = await wakeRequests(wait.id);
    expect(skipped.map((w) => [w.status, w.reason])).toEqual([['skipped', 'token_ceiling']]);
    const runsBefore = await newRuns(f);

    // Before reset: sweeps (including a restart) do not retry and do not spend.
    vi.setSystemTime(new Date('2026-12-02T23:59:00.000Z'));
    await externalJobWaitService(db, { heartbeat: heartbeatService(db, { autoDispatchQueuedRuns: false }) }).dispatchPendingWakes();
    await poll();
    expect(await wakeRequests(wait.id)).toHaveLength(1);
    expect((await waitRow(wait.id)).wakeStatus).toBe('deferred');

    // After the UTC reset, a restarted server's first pass picks it up once.
    vi.setSystemTime(new Date('2026-12-03T00:00:30.000Z'));
    const restarted = externalJobWaitService(db, { heartbeat: heartbeatService(db, { autoDispatchQueuedRuns: false }) });
    await pollLaunchStudioReceipts({ config, waits: restarted });
    wait = await waitRow(wait.id);
    expect(wait).toMatchObject({ wakeStatus: 'queued', wakeNotBefore: null });
    const pickups = (await newRuns(f)).filter((r) => !runsBefore.some((b) => b.id === r.id));
    expect(pickups).toHaveLength(1);
    expect((pickups[0]!.contextSnapshot as Record<string, unknown>).issueId).toBe(f.issue.id);
    await restarted.dispatchPendingWakes();
    await poll();
    expect((await newRuns(f)).filter((r) => !runsBefore.some((b) => b.id === r.id))).toHaveLength(1);
  });

  it('an unrelated blocker holds the wake (deferred with its reason); when another wake picks the issue up after the blocker resolves, the retry stands down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T12:00:00.000Z'));
    const f = await fixture();
    const [blocker] = await db.insert(issues).values({ companyId: f.company.id, title: 'Rights check', status: 'todo' }).returning();
    await db.insert(issueRelations).values({ companyId: f.company.id, issueId: blocker!.id, relatedIssueId: f.issue.id, type: 'blocks' });
    const job = jobId(at(f, 30), 'revise', 'b1');
    const reg = await register(f, { jobId: job });
    studio.projects.set(SLUG, [{ id: job, stage: 'revise', state: 'succeeded', endedAt: null, revision: 'eeeeeee' }]);
    await poll();
    const wait = await waitRow(reg.json.wait.id);
    expect(wait).toMatchObject({ wakeStatus: 'deferred', wakeReason: 'issue_dependencies_blocked' });
    expect(wait.wakeNotBefore!.getTime()).toBeGreaterThan(Date.now());
    expect(await newRuns(f)).toHaveLength(0);
    const [stillBlocker] = await db.select().from(issues).where(eq(issues.id, blocker!.id));
    expect(stillBlocker!.status).toBe('todo');

    // The blocker resolves and the existing blocker-resolved wake starts Lena on the issue.
    await db.update(issues).set({ status: 'done' }).where(eq(issues.id, blocker!.id));
    await heartbeat.wakeup(f.lena.agent.id, { source: 'automation', triggerDetail: 'system', reason: 'issue_blockers_resolved',
      payload: { issueId: f.issue.id }, contextSnapshot: { issueId: f.issue.id, wakeReason: 'issue_blockers_resolved' } });
    expect(await newRuns(f)).toHaveLength(1);
    vi.setSystemTime(new Date(wait.wakeNotBefore!.getTime() + 1000));
    await waits().dispatchPendingWakes();
    expect(await waitRow(wait.id)).toMatchObject({ wakeStatus: 'superseded' });
    expect(await newRuns(f)).toHaveLength(1);
  });

  it('a closed issue is left alone, and a reassigned issue gets the receipt but no wake for the old assignee', async () => {
    const closed = await fixture();
    const job1 = jobId(at(closed, 1), 'revise', 'x1');
    const c = await register(closed, { jobId: job1 });
    await db.update(issues).set({ status: 'done' }).where(eq(issues.id, closed.issue.id));
    const moved = await fixture();
    const job2 = jobId(at(moved, 2), 'revise', 'x2');
    const m = await register(moved, { jobId: job2 });
    await db.update(issues).set({ assigneeAgentId: moved.maya.agent.id }).where(eq(issues.id, moved.issue.id));
    // Both companies wait on the same slug name; each consumes only its own exact job.
    studio.projects.set(SLUG, [
      { id: job1, stage: 'revise', state: 'succeeded', endedAt: null, revision: 'fffffff' },
      { id: job2, stage: 'revise', state: 'succeeded', endedAt: null, revision: 'abcdef0' },
    ]);
    await poll();
    expect(await waitRow(c.json.wait.id)).toMatchObject({ status: 'matched', wakeStatus: 'not_eligible', wakeReason: 'issue_closed', receiptCommentId: null });
    expect(await receiptComments(closed.issue.id)).toHaveLength(0);
    const [closedIssue] = await db.select().from(issues).where(eq(issues.id, closed.issue.id));
    expect(closedIssue!.status).toBe('done');
    expect(await waitRow(m.json.wait.id)).toMatchObject({ status: 'matched', wakeStatus: 'not_eligible', wakeReason: 'assignee_changed' });
    expect(await receiptComments(moved.issue.id)).toHaveLength(1);
    expect(await wakeRequests(m.json.wait.id)).toHaveLength(0);
  });

  it('only the assignee agent or a board user of the company may register or bind, and only for a project the company is configured to read', async () => {
    const f = await fixture();
    const g = await fixture({ slugPrefix: 'other-tenant-' });
    const body = { provider: 'launch_studio', projectSlug: SLUG, stage: 'revise' };
    expect((await call('POST', `/issues/${f.issue.id}/external-job-waits`, f.maya.token, body, f.maya.run.id)).status).toBe(403);
    expect([403, 404]).toContain((await call('POST', `/issues/${f.issue.id}/external-job-waits`, g.lena.token, body, g.lena.run.id)).status);
    expect([403, 404]).toContain((await call('POST', `/issues/${f.issue.id}/external-job-waits`, g.boardToken, body)).status);
    expect((await call('POST', `/issues/${g.issue.id}/external-job-waits`, g.lena.token, body, g.lena.run.id)).status).toBe(422);
    const byOperator = await call('POST', `/issues/${f.issue.id}/external-job-waits`, f.boardToken, body);
    expect(byOperator.status).toBe(201);
    const waitId = (await byOperator.json()).wait.id as string;
    const job = jobId(new Date(Date.now() + 60_000), 'revise', 'z1'); // launched after the operator's wait opened
    // Binding: not another agent of the company, not another company.
    expect((await call('POST', `/issues/${f.issue.id}/external-job-waits/${waitId}/bind`, f.maya.token, { jobId: job }, f.maya.run.id)).status).toBe(403);
    expect([403, 404]).toContain((await call('POST', `/issues/${f.issue.id}/external-job-waits/${waitId}/bind`, g.boardToken, { jobId: job })).status);
    expect((await call('POST', `/issues/${f.issue.id}/external-job-waits/${waitId}/bind`, f.lena.token, { jobId: job }, f.lena.run.id)).status).toBe(200);
    // Members other than the board do not see the private hand-off code.
    const asAgent = await (await call('GET', `/issues/${f.issue.id}/external-job-waits`, f.lena.token, undefined, f.lena.run.id)).json();
    expect(asAgent.waits.every((w: Record<string, unknown>) => !('handoffToken' in w))).toBe(true);
    expect(await db.select().from(externalJobWaits).where(eq(externalJobWaits.issueId, g.issue.id))).toHaveLength(0);
  });

  it('review fix: a paused agent holds the wake (deferred, not failed); once active again it is picked up once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T12:00:00.000Z'));
    const f = await fixture();
    const job = jobId(at(f, 30), 'revise', 'p1');
    const reg = await register(f, { jobId: job });
    await db.update(agents).set({ status: 'paused' }).where(eq(agents.id, f.lena.agent.id));
    studio.projects.set(SLUG, [{ id: job, stage: 'revise', state: 'succeeded', endedAt: null, revision: '9999999' }]);
    for (let i = 0; i < 7; i++) {
      await poll();
      vi.setSystemTime(new Date(Date.now() + 7 * 60 * 60_000)); // past every backoff
    }
    let wait = await waitRow(reg.json.wait.id);
    expect(wait).toMatchObject({ status: 'matched', wakeStatus: 'deferred', wakeReason: 'agent_paused', wakeErrorCount: 0 });
    expect(await newRuns(f)).toHaveLength(0);
    await db.update(agents).set({ status: 'active' }).where(eq(agents.id, f.lena.agent.id));
    vi.setSystemTime(new Date(wait.wakeNotBefore!.getTime() + 1000));
    await poll();
    wait = await waitRow(reg.json.wait.id);
    expect(wait.wakeStatus).toBe('queued');
    expect(await newRuns(f)).toHaveLength(1);
  });

  it('review fix: a job echoed with one wait\'s code but bound to another wait goes to the bound wait only, and the project keeps working', async () => {
    const f = await fixture();
    const [y] = await db.insert(issues).values({ companyId: f.company.id, title: 'Y', status: 'blocked', assigneeAgentId: f.maya.agent.id }).returning();
    const [z] = await db.insert(issues).values({ companyId: f.company.id, title: 'Z', status: 'blocked', assigneeAgentId: f.lena.agent.id }).returning();
    const w1 = await register(f);
    const w2 = await register(f, {}, 'maya', y!.id);
    const w3 = await register(f, {}, 'lena', z!.id);
    const j = jobId(new Date(Date.now() + 60_000), 'revise', 'dup');
    const k = jobId(new Date(Date.now() + 120_000), 'revise', 'other');
    expect((await operatorBinds(f, w2.json.wait.id, j, y!.id)).status).toBe(200);
    expect((await operatorBinds(f, w3.json.wait.id, k, z!.id)).status).toBe(200);
    studio.projects.set(SLUG, [
      { id: j, stage: 'revise', state: 'succeeded', endedAt: null, revision: '1212121', handoff: w1.json.wait.handoffToken! },
      { id: k, stage: 'revise', state: 'succeeded', endedAt: null, revision: '3434343' },
    ]);
    expect((await poll()).consumed).toBe(2);
    expect(await waitRow(w1.json.wait.id)).toMatchObject({ status: 'waiting', jobId: null });
    expect(await waitRow(w2.json.wait.id)).toMatchObject({ status: 'matched', jobId: j });
    expect(await waitRow(w3.json.wait.id)).toMatchObject({ status: 'matched', jobId: k });
    expect((await waitRow(w1.json.wait.id)).lastPollError).toBeNull();
  });

  it('review fix: deleting the receipt comment clears the pointer, and deleting the issue removes its waits', async () => {
    const f = await fixture();
    const job = jobId(at(f, 1), 'revise', 'd1');
    const reg = await register(f, { jobId: job });
    studio.projects.set(SLUG, [{ id: job, stage: 'revise', state: 'succeeded', endedAt: null, revision: '5656565' }]);
    await poll();
    const wait = await waitRow(reg.json.wait.id);
    await db.delete(issueComments).where(eq(issueComments.id, wait.receiptCommentId!));
    expect((await waitRow(wait.id)).receiptCommentId).toBeNull();
    // An issue with nothing else attached but a wait can be deleted, and the wait goes with it.
    const [bare] = await db.insert(issues).values({ companyId: f.company.id, title: 'Bare', status: 'blocked', assigneeAgentId: f.lena.agent.id }).returning();
    await waits().registerWait({ companyId: f.company.id, issueId: bare!.id, wait: { provider: 'launch_studio', projectSlug: SLUG, stage: 'revise', jobId: null, notBefore: null }, actor: { type: 'user', id: f.userId } });
    expect(await db.select().from(externalJobWaits).where(eq(externalJobWaits.issueId, bare!.id))).toHaveLength(1);
    await db.delete(issues).where(eq(issues.id, bare!.id));
    expect(await db.select().from(externalJobWaits).where(eq(externalJobWaits.issueId, bare!.id))).toHaveLength(0);
  });

  it('review fix: a wait naming a job launched before its window, behind more than a page of newer jobs, is still read and consumed', async () => {
    const f = await fixture();
    const old = jobId(at(f, -120), 'revise', 'old');
    const newer = Array.from({ length: 12 }, (_, i) => ({ id: jobId(at(f, -60 + i), 'critique', `n${i}`), stage: 'critique', state: 'succeeded', endedAt: null, revision: null }));
    studio.projects.set(SLUG, [{ id: old, stage: 'revise', state: 'succeeded', endedAt: null, revision: '7878787' }, ...newer]);
    const reg = await register(f, { jobId: old });
    expect(new Date(reg.json.wait.notBefore).getTime()).toBeLessThanOrEqual(at(f, -120).getTime());
    await poll();
    expect(await waitRow(reg.json.wait.id)).toMatchObject({ status: 'matched', jobId: old });
  });

  it('review fix: a malformed wait id is a 404, and a poll error is stored as a fixed code', async () => {
    const f = await fixture();
    expect((await call('POST', `/issues/${f.issue.id}/external-job-waits/not-a-uuid/bind`, f.boardToken, { jobId: jobId(new Date(), 'revise', 'x') })).status).toBe(404);
    const reg = await register(f);
    studio.setDown(true);
    await poll();
    expect((await waitRow(reg.json.wait.id)).lastPollError).toBe('studio_http_503');
  });

  it('operator comment: a board user posting the job id on the waiting issue links it, and the receipt hands the issue back once', async () => {
    const f = await fixture();
    const reg = await register(f);
    const job = jobId(new Date(Date.now() + 60_000), 'revise', 'be2b');
    // The operator's usual note, in the words used on YARA-19.
    await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id, authorUserId: f.userId,
      body: `Lena — I authorized the private revise in the Mac Studio operator console. Studio accepted the job on the existing project ${SLUG}, ID ${job}. Resume with get_job.` });
    studio.projects.set(SLUG, [{ id: job, stage: 'revise', state: 'succeeded', endedAt: null, revision: '03d9040' }]);
    expect((await poll()).consumed).toBe(1);
    expect(await waitRow(reg.json.wait.id)).toMatchObject({ status: 'matched', jobId: job, wakeStatus: 'queued' });
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.issue.id), eq(activityLog.action, 'issue.external_job_receipt')));
    expect((audit!.details as Record<string, unknown>).correlatedBy).toBe('operator_comment');
    expect(await newRuns(f)).toHaveLength(1);
    expect((await poll()).consumed).toBe(0);
  });

  it('operator comment: an agent naming the job, two named jobs, or a job launched before the wait do not link anything', async () => {
    const f = await fixture();
    const reg = await register(f);
    const a = jobId(new Date(Date.now() + 60_000), 'revise', 'aaa1');
    const b = jobId(new Date(Date.now() + 120_000), 'revise', 'bbb2');
    const old = jobId(at(f, -30), 'revise', 'old3');
    studio.projects.set(SLUG, [
      { id: a, stage: 'revise', state: 'succeeded', endedAt: null, revision: '1111111' },
      { id: b, stage: 'revise', state: 'succeeded', endedAt: null, revision: '2222222' },
      { id: old, stage: 'revise', state: 'succeeded', endedAt: null, revision: '3333333' },
    ]);
    // An agent (even the assignee) posting a job id does not link it.
    await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id, authorAgentId: f.lena.agent.id, body: `My job is ${a}.` });
    // A board user naming a job launched before the wait opened does not link it.
    await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id, authorUserId: f.userId, body: `For reference, ${old} was the earlier revise.` });
    expect((await poll()).consumed).toBe(0);
    // A board user naming two candidate jobs is ambiguous: nothing is linked.
    await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id, authorUserId: f.userId, body: `Started ${a}, then ${b} as a retry.` });
    expect((await poll()).consumed).toBe(0);
    expect(await waitRow(reg.json.wait.id)).toMatchObject({ status: 'waiting', jobId: null });
    expect(await newRuns(f)).toHaveLength(0);
  });

  it('a Studio without job receipts is reported on the wait as studio_receipts_unavailable, and nothing is consumed', async () => {
    const f = await fixture();
    const reg = await register(f);
    studio.projects.set(SLUG, [{ id: jobId(new Date(Date.now() + 60_000), 'revise', 'r0'), stage: 'revise', state: 'succeeded', endedAt: null, revision: '1234567' }]);
    const noReceipts = async (url: string | URL | Request, init?: RequestInit) => {
      const res = await fetch(url, init);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.method !== 'tools/call') return res;
      const json = await res.json();
      const data = JSON.parse(json.result.content[0].text);
      delete data.jobReceipts; delete data.nextReceiptCursor;
      json.result.content[0].text = JSON.stringify(data);
      return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await pollLaunchStudioReceipts({ config, waits: waits(), fetchImpl: noReceipts as typeof fetch });
    expect(await waitRow(reg.json.wait.id)).toMatchObject({ status: 'waiting', lastPollError: 'studio_receipts_unavailable' });
  });
});

describe('Launch Studio receipts configuration', () => {
  it('needs an https (or loopback) url, a bearer file and a specific per-company slug prefix', async () => {
    const { parseLaunchStudioReceiptsConfig, launchStudioProjectAllowed } = await import('../services/launch-studio-receipts.js');
    const company = randomUUID();
    expect(parseLaunchStudioReceiptsConfig(undefined)).toBeNull();
    expect(parseLaunchStudioReceiptsConfig('{not json')).toBeNull();
    expect(parseLaunchStudioReceiptsConfig(JSON.stringify({ url: 'http://studio.example/mcp', bearerFile: '/b', companies: { [company]: { slugPrefix: 'yarda-growth-' } } }))).toBeNull();
    expect(parseLaunchStudioReceiptsConfig(JSON.stringify({ url: 'https://s/mcp', bearerFile: '/b', companies: { [company]: { slugPrefix: '' } } }))).toBeNull();
    expect(parseLaunchStudioReceiptsConfig(JSON.stringify({ url: 'https://s/mcp', bearerFile: '/b', companies: { [company]: { slugPrefix: 'yarda' } } }))).toBeNull();
    const config = parseLaunchStudioReceiptsConfig(JSON.stringify({ url: 'https://s/mcp', bearerFile: '/b', companies: { [company]: { slugPrefix: 'yarda-growth-' } }, intervalSec: 5 }));
    expect(config).toMatchObject({ intervalSec: 60 });
    expect(launchStudioProjectAllowed(config, company, 'yarda-growth-facebook-site-walk')).toBe(true);
    expect(launchStudioProjectAllowed(config, company, 'yarda-growth-')).toBe(false);
    expect(launchStudioProjectAllowed(config, company, 'internal-yarda-mcp-check-20261124')).toBe(false);
    expect(launchStudioProjectAllowed(config, randomUUID(), 'yarda-growth-facebook-site-walk')).toBe(false);
    // Review fix: overlapping or equal prefixes across companies are refused.
    const other = randomUUID();
    expect(parseLaunchStudioReceiptsConfig(JSON.stringify({ url: 'https://s/mcp', bearerFile: '/b', companies: { [company]: { slugPrefix: 'yarda-' }, [other]: { slugPrefix: 'yarda-growth-' } } }))).toBeNull();
    expect(parseLaunchStudioReceiptsConfig(JSON.stringify({ url: 'https://s/mcp', bearerFile: '/b', companies: { [company]: { slugPrefix: 'yarda-growth-' }, [other]: { slugPrefix: 'yarda-growth-' } } }))).toBeNull();
    expect(parseLaunchStudioReceiptsConfig(JSON.stringify({ url: 'https://s/mcp', bearerFile: '/b', companies: { [company]: { slugPrefix: 'yarda-growth-' }, [other]: { slugPrefix: 'acme-video-' } } }))).not.toBeNull();
  });

  it('parses receipts strictly: a malformed hand-off code or revision is dropped, an unfinished job ignored', async () => {
    const { parseExternalJobReceipts, externalJobLaunchedAt, commentNamesJob } = await import('../services/external-job-waits.js');
    expect(commentNamesJob('ID 20261201-162621-revise-be2b.', '20261201-162621-revise-be2b')).toBe(true);
    expect(commentNamesJob('ID 20261201-162621-revise-be2b2', '20261201-162621-revise-be2b')).toBe(false);
    expect(commentNamesJob('x20261201-162621-revise-be2b', '20261201-162621-revise-be2b')).toBe(false);
    expect(externalJobLaunchedAt('launch_studio', '20261201-162621-revise-be2b')?.toISOString()).toBe('2026-12-01T16:26:21.000Z');
    expect(externalJobLaunchedAt('launch_studio', 'revise-be2b')).toBeNull();
    const parsed = parseExternalJobReceipts([
      { id: '20261201-162621-revise-be2b', stage: 'revise', state: 'succeeded', endedAt: '2026-12-01T16:27:59.548Z', revision: '03d9040', handoff: 'jw_short' },
      { id: '20261201-162622-revise-run1', stage: 'revise', state: 'running', endedAt: null, revision: null },
      { id: '../etc', stage: 'revise', state: 'succeeded' },
    ]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ revision: '03d9040', handoff: null });
  });
});
