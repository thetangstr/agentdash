/**
 * AgentDash: an issue's one-use wait on a job in an external job system, and
 * the automatic hand-back to its assignee when that job finishes.
 *
 * YARA-19 (2026-12-01): Lena's unattended run was refused before Launch Studio
 * allocated a job id, so she parked the issue `blocked`. An operator ran the
 * revise job (20261201-162621-revise-be2b, commit 03d9040) and nothing told her.
 *
 * Correlation is exact, never by timing (an unrelated operator job of the same
 * project and stage must never consume a wait). A wait is consumed only by:
 *   - the job id given at registration (the registrant was told it), or
 *   - the job id bound to the wait at dispatch (`bindJob`: the operator who
 *     launches the job, or the assignee once it is told the id), or
 *   - the wait's private one-use `handoffToken` echoed on the job's receipt
 *     (the dispatcher passes the token to the job system), or
 *   - a human board user's comment on the waiting issue that names exactly one
 *     finished job of that stage launched in the wait's window (operators
 *     already post "Studio accepted the job … ID <id>" when they start one).
 *     Agent comments never bind; two named candidates bind nothing.
 * Without one of those the wait stays open (fail closed).
 *
 * Receipts are read from the job system by `ingestReceipts` (the Launch Studio
 * poller feeds it); nobody posts a completion. A job consumes at most one wait
 * (unique index); an issue holds at most one open wait per project and stage.
 * Consuming, in one transaction: bind the job, post one attributed receipt
 * comment (only while the issue is open), and mark the wake `pending` (only
 * while the awaited agent is still the assignee and the issue is open and not
 * in backlog).
 *
 * The wake goes through the ordinary `heartbeat.wakeup`, so the token ceiling,
 * budgets, relation blockers, tree holds and paused agents apply as for any
 * wake (its reason classes as a comment wake, which the ceiling pauses). A wake
 * the heartbeat skips is not "queued": it is `deferred` with the real reason
 * and the instant it may next run (the ceiling's `liftsAt`, or a backoff for
 * holds that do not say), then retried through the same checks. A retry first
 * looks for a run the agent already started on this issue since the receipt
 * (another wake picked it up) and then stands down, so there is one pickup.
 * Dispatch is at-most-once across replays and restarts: a claim column plus a
 * lookup of the wake's idempotency key; `dispatchPendingWakes` finishes what a
 * crash or a hold left.
 *
 * Not done here: no status change (the woken run checks the issue out as for
 * any wake), no job-system action, no approval, review-stage or publication
 * change. Receipt fields are validated; no free text from the job system is
 * copied into the comment.
 */
import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, gte, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, externalJobWaits, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { conflict, HttpError, notFound, unprocessable } from "../errors.js";
import type { heartbeatService, WakeupSkip } from "./heartbeat.js";
import { insertActivity, publishActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

export const EXTERNAL_JOB_PROVIDERS = ["launch_studio"] as const;
export type ExternalJobProvider = (typeof EXTERNAL_JOB_PROVIDERS)[number];
export const EXTERNAL_JOB_TERMINAL_STATES = ["succeeded", "failed", "cancelled"] as const;
/** Wake reason; classed as a comment wake in run-facts, so the daily token ceiling pauses it. */
export const EXTERNAL_JOB_WAKE_REASON = "external_job_completed";
/** How far back a wait's window may reach (an agent waiting on a job launched earlier in its own run). */
export const MAX_NOT_BEFORE_LOOKBACK_MS = 24 * 60 * 60_000;
/** A `dispatching` claim older than this is treated as interrupted (crash between claim and mark). */
export const STALE_DISPATCH_MS = 2 * 60_000;
/** Backoff for a hold that does not say when it lifts: 15 min, doubling, at most 6 h. */
const HOLD_BACKOFF_MS = 15 * 60_000;
const HOLD_BACKOFF_MAX_MS = 6 * 60 * 60_000;
const MAX_WAKE_ERRORS = 5;
/** A wake still held this long after its receipt stops retrying (the receipt comment stays on the issue). */
export const MAX_HOLD_MS = 7 * 24 * 60 * 60_000;

const PROVIDER_LABEL: Record<ExternalJobProvider, string> = { launch_studio: "Launch Studio" };
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,119}$/;
const STAGE_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const JOB_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const REVISION_RE = /^[0-9a-f]{7,64}$/;
const HANDOFF_RE = /^jw_[A-Za-z0-9_-]{24,64}$/;
const CLOSED = new Set(["done", "cancelled"]);

/**
 * When a job was launched, from its id. Launch Studio ids start with the UTC
 * launch timestamp (`20261201-162621-revise-be2b`). Used only to refuse
 * binding a job launched before the wait's window; never to choose a job.
 */
export function externalJobLaunchedAt(provider: string, jobId: string): Date | null {
  if (provider !== "launch_studio") return null;
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(jobId);
  if (!m) return null;
  const at = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  return Number.isNaN(at.getTime()) ? null : at;
}

export function newHandoffToken() {
  return `jw_${randomBytes(24).toString("base64url")}`;
}

export interface ExternalJobWaitInput {
  provider: ExternalJobProvider;
  projectSlug: string;
  stage: string;
  jobId: string | null;
  notBefore: Date | null;
}

function parseJobId(value: unknown): string {
  if (typeof value !== "string" || !JOB_RE.test(value)) throw unprocessable("jobId must be the job system's job id");
  return value;
}

export function parseExternalJobWaitInput(input: unknown, now = new Date()): ExternalJobWaitInput {
  const body = (input ?? {}) as Record<string, unknown>;
  const { provider, projectSlug, stage } = body;
  if (typeof provider !== "string" || !(EXTERNAL_JOB_PROVIDERS as readonly string[]).includes(provider)) {
    throw unprocessable(`provider must be one of: ${EXTERNAL_JOB_PROVIDERS.join(", ")}`);
  }
  if (typeof projectSlug !== "string" || !SLUG_RE.test(projectSlug)) throw unprocessable("projectSlug must be a project slug (lowercase letters, digits, hyphens)");
  if (typeof stage !== "string" || !STAGE_RE.test(stage)) throw unprocessable("stage must be a stage name");
  const jobId = body.jobId === undefined || body.jobId === null ? null : parseJobId(body.jobId);
  let notBefore: Date | null = null;
  if (body.notBefore !== undefined && body.notBefore !== null) {
    const parsed = typeof body.notBefore === "string" ? new Date(body.notBefore) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) throw unprocessable("notBefore must be an ISO timestamp");
    if (parsed.getTime() > now.getTime() + 60_000) throw unprocessable("notBefore cannot be in the future");
    if (parsed.getTime() < now.getTime() - MAX_NOT_BEFORE_LOOKBACK_MS) throw unprocessable("notBefore can reach back at most 24 hours");
    notBefore = parsed;
  }
  return { provider: provider as ExternalJobProvider, projectSlug, stage, jobId, notBefore };
}

export function parseBindJobInput(input: unknown) {
  return { jobId: parseJobId(((input ?? {}) as Record<string, unknown>).jobId) };
}

/** One finished job as the job system reports it. Anything that does not validate is ignored. */
export interface ExternalJobReceipt {
  id: string;
  stage: string;
  state: (typeof EXTERNAL_JOB_TERMINAL_STATES)[number];
  endedAt: Date | null;
  revision: string | null;
  /** The wait's handoff token, when the job system echoes the one it was dispatched with. */
  handoff: string | null;
}

export function parseExternalJobReceipts(input: unknown): ExternalJobReceipt[] {
  if (!Array.isArray(input)) return [];
  const out: ExternalJobReceipt[] = [];
  for (const raw of input) {
    const r = (raw ?? {}) as Record<string, unknown>;
    if (typeof r.id !== "string" || !JOB_RE.test(r.id)) continue;
    if (typeof r.stage !== "string" || !STAGE_RE.test(r.stage)) continue;
    if (typeof r.state !== "string" || !(EXTERNAL_JOB_TERMINAL_STATES as readonly string[]).includes(r.state)) continue;
    const endedAt = typeof r.endedAt === "string" ? new Date(r.endedAt) : null;
    out.push({
      id: r.id,
      stage: r.stage,
      state: r.state as ExternalJobReceipt["state"],
      endedAt: endedAt && !Number.isNaN(endedAt.getTime()) ? endedAt : null,
      revision: typeof r.revision === "string" && REVISION_RE.test(r.revision) ? r.revision : null,
      handoff: typeof r.handoff === "string" && HANDOFF_RE.test(r.handoff) ? r.handoff : null,
    });
  }
  return out;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type WaitRow = typeof externalJobWaits.$inferSelect;
type Heartbeat = Pick<ReturnType<typeof heartbeatService>, "wakeup">;
type Publication = Awaited<ReturnType<typeof insertActivity>>;
type Actor = { type: "agent" | "user"; id: string; runId?: string | null };
type Via = "job" | "handoff" | "operator_comment";
const VIA_LABEL: Record<Via, string> = {
  job: "its exact job id",
  handoff: "the wait's private hand-off code echoed by the job",
  operator_comment: "a board user's comment on this issue naming the job",
};

/** Whether `text` names `jobId` as a whole token (not inside a longer id). */
export function commentNamesJob(text: string, jobId: string) {
  let from = 0;
  for (;;) {
    const at = text.indexOf(jobId, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : text[at - 1]!;
    const after = text[at + jobId.length] ?? "";
    if (!/[A-Za-z0-9_-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) return true;
    from = at + 1;
  }
}

export function externalJobWakeIdempotencyKey(wait: Pick<WaitRow, "id">) {
  return `external_job_wait:${wait.id}`;
}

export function externalJobWaitService(db: Db, deps: { heartbeat: Heartbeat }) {
  async function lockIssue(tx: Tx, companyId: string, issueId: string) {
    const [issue] = await tx.select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId, identifier: issues.identifier })
      .from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("update");
    if (!issue) throw notFound("Issue not found");
    return issue;
  }

  async function assertJobFree(tx: Tx, wait: Pick<WaitRow, "companyId" | "provider" | "projectSlug" | "stage">, jobId: string) {
    const [taken] = await tx.select({ id: externalJobWaits.id }).from(externalJobWaits).where(and(
      eq(externalJobWaits.companyId, wait.companyId), eq(externalJobWaits.provider, wait.provider),
      eq(externalJobWaits.projectSlug, wait.projectSlug), eq(externalJobWaits.stage, wait.stage), eq(externalJobWaits.jobId, jobId),
    ));
    if (taken) throw conflict("That job is already bound to a wait.");
  }

  async function registerWait(input: { companyId: string; issueId: string; wait: ExternalJobWaitInput; actor: Actor }) {
    const now = new Date();
    const result = await db.transaction(async (tx) => {
      const issue = await lockIssue(tx, input.companyId, input.issueId);
      if (CLOSED.has(issue.status)) throw conflict("This issue is closed; a closed issue cannot wait on a job.");
      if (!issue.assigneeAgentId) throw conflict("This issue has no assignee agent to hand the job back to.");
      if (input.actor.type === "agent" && input.actor.id !== issue.assigneeAgentId) {
        throw conflict("Only the issue's assignee agent can register what it is waiting on.");
      }
      const { provider, projectSlug, stage, jobId } = input.wait;
      const [open] = await tx.select().from(externalJobWaits).where(and(
        eq(externalJobWaits.companyId, input.companyId), eq(externalJobWaits.issueId, issue.id),
        eq(externalJobWaits.provider, provider), eq(externalJobWaits.projectSlug, projectSlug),
        eq(externalJobWaits.stage, stage), eq(externalJobWaits.status, "waiting"),
      )).for("update");
      if (open) {
        if (jobId && open.jobId && open.jobId !== jobId) throw conflict("This issue already waits on a different job of that stage.");
        if (jobId && !open.jobId) {
          await assertJobFree(tx, open, jobId);
          const namedLaunch = externalJobLaunchedAt(open.provider, jobId);
          const widened = namedLaunch && namedLaunch.getTime() < open.notBefore.getTime() ? namedLaunch : open.notBefore;
          const [bound] = await tx.update(externalJobWaits).set({ jobId, notBefore: widened, updatedAt: now }).where(eq(externalJobWaits.id, open.id)).returning();
          return { wait: bound!, created: false, publish: [] as Publication[] };
        }
        return { wait: open, created: false, publish: [] as Publication[] };
      }
      if (jobId) await assertJobFree(tx, { companyId: input.companyId, provider, projectSlug, stage }, jobId);
      // The window starts at an agent's current run start (the refused attempt
      // was in that run), otherwise now. It only guards binds; it never picks a job.
      let notBefore = input.wait.notBefore;
      if (!notBefore && input.actor.type === "agent" && input.actor.runId) {
        const [run] = await tx.select({ startedAt: heartbeatRuns.startedAt, createdAt: heartbeatRuns.createdAt, agentId: heartbeatRuns.agentId, companyId: heartbeatRuns.companyId })
          .from(heartbeatRuns).where(eq(heartbeatRuns.id, input.actor.runId));
        if (run && run.agentId === input.actor.id && run.companyId === input.companyId) {
          const start = run.startedAt ?? run.createdAt;
          if (start && start.getTime() >= now.getTime() - MAX_NOT_BEFORE_LOOKBACK_MS) notBefore = start;
        }
      }
      // A named job launched before the window widens it, so its receipt is read (reversed order).
      const namedLaunch = jobId ? externalJobLaunchedAt(provider, jobId) : null;
      if (namedLaunch && namedLaunch.getTime() < (notBefore ?? now).getTime()) notBefore = namedLaunch;
      const [created] = await tx.insert(externalJobWaits).values({
        companyId: input.companyId,
        issueId: issue.id,
        awaitedAgentId: issue.assigneeAgentId,
        provider, projectSlug, stage, jobId,
        handoffToken: newHandoffToken(),
        notBefore: notBefore ?? now,
        registeredByActorType: input.actor.type,
        registeredByActorId: input.actor.id,
      }).returning();
      const publish = [await insertActivity(tx, {
        companyId: input.companyId,
        actorType: input.actor.type,
        actorId: input.actor.id,
        agentId: input.actor.type === "agent" ? input.actor.id : null,
        runId: input.actor.runId ?? null,
        action: "issue.external_job_wait_registered",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier, waitId: created!.id, provider, projectSlug, stage, jobId,
          notBefore: created!.notBefore.toISOString(), awaitedAgentId: issue.assigneeAgentId,
        },
      })];
      return { wait: created!, created: true, publish };
    });
    for (const p of result.publish) publishActivity(p);
    return result;
  }

  /**
   * Bind the exact job to an open wait: the operator who dispatches it, or the
   * assignee once told the id. One-use: a wait binds one job, a job one wait.
   */
  async function bindJob(input: { companyId: string; issueId: string; waitId: string; jobId: string; actor: Actor }) {
    const result = await db.transaction(async (tx) => {
      const issue = await lockIssue(tx, input.companyId, input.issueId);
      if (input.actor.type === "agent" && input.actor.id !== issue.assigneeAgentId) throw conflict("Only the issue's assignee agent can bind its wait.");
      const [wait] = await tx.select().from(externalJobWaits).where(and(
        eq(externalJobWaits.id, input.waitId), eq(externalJobWaits.companyId, input.companyId), eq(externalJobWaits.issueId, issue.id),
      )).for("update");
      if (!wait) throw notFound("Wait not found");
      if (wait.status !== "waiting") throw conflict("This wait was already consumed.");
      if (wait.jobId) {
        if (wait.jobId === input.jobId) return { wait, publish: [] as Publication[] };
        throw conflict("This wait is already bound to a different job.");
      }
      const launchedAt = externalJobLaunchedAt(wait.provider, input.jobId);
      if (launchedAt && launchedAt.getTime() < wait.notBefore.getTime()) throw conflict("That job was launched before this wait opened.");
      await assertJobFree(tx, wait, input.jobId);
      const [bound] = await tx.update(externalJobWaits).set({ jobId: input.jobId, updatedAt: new Date() }).where(eq(externalJobWaits.id, wait.id)).returning();
      const publish = [await insertActivity(tx, {
        companyId: input.companyId,
        actorType: input.actor.type,
        actorId: input.actor.id,
        agentId: input.actor.type === "agent" ? input.actor.id : null,
        runId: input.actor.runId ?? null,
        action: "issue.external_job_wait_bound",
        entityType: "issue",
        entityId: issue.id,
        details: { identifier: issue.identifier, waitId: wait.id, provider: wait.provider, projectSlug: wait.projectSlug, stage: wait.stage, jobId: input.jobId },
      })];
      return { wait: bound!, publish };
    });
    for (const p of result.publish) publishActivity(p);
    return result.wait;
  }

  function receiptComment(wait: WaitRow, via: Via) {
    const provider = PROVIDER_LABEL[wait.provider as ExternalJobProvider] ?? wait.provider;
    return [
      `**${provider} job receipt (automatic).** Job \`${wait.jobId}\` (stage \`${wait.stage}\`, project \`${wait.projectSlug}\`) **${wait.receiptState}**`
        + `${wait.receiptEndedAt ? ` at ${wait.receiptEndedAt.toISOString()}` : ""}`
        + `${wait.receiptRevision ? `; revision \`${wait.receiptRevision}\`` : ""}.`,
      `It consumed this issue's wait on \`${wait.stage}\` by ${VIA_LABEL[via]}, read from ${provider}'s job receipts by HQ.`,
      "This records what the job system reported. It is not a review or an approval: Studio's human gates and publication approval are unchanged.",
    ].join("\n\n");
  }

  /** Consume one wait with its exact receipt, in the caller's transaction. */
  async function consume(tx: Tx, wait: WaitRow, receipt: ExternalJobReceipt, via: Via, source: string, bindingCommentId: string | null = null) {
    const now = new Date();
    const [bound] = await tx.update(externalJobWaits).set({
      status: "matched", jobId: receipt.id, receiptState: receipt.state, receiptEndedAt: receipt.endedAt,
      // Database time, so "a run started since the receipt" compares on one clock (heartbeat_runs.created_at).
      receiptRevision: receipt.revision, receiptSource: source, matchedAt: sql`clock_timestamp()`, updatedAt: now,
    }).where(and(eq(externalJobWaits.id, wait.id), eq(externalJobWaits.status, "waiting"))).returning();
    if (!bound) return { publish: [] as Publication[], pendingWake: false };
    const [issue] = await tx.select({
      id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId, hiddenAt: issues.hiddenAt, identifier: issues.identifier,
    }).from(issues).where(and(eq(issues.id, bound.issueId), eq(issues.companyId, bound.companyId)));
    // Not locked: ingest locks waits only, while register and bind lock the issue then the wait,
    // so the two never wait on each other in opposite order. The wake re-reads eligibility anyway.
    let commentId: string | null = null;
    let notEligible: string | null = null;
    const publish: Publication[] = [];
    if (!issue) notEligible = "issue_missing";
    else if (CLOSED.has(issue.status)) notEligible = "issue_closed";
    else if (issue.hiddenAt) notEligible = "issue_hidden";
    else {
      const [comment] = await tx.insert(issueComments).values({ companyId: bound.companyId, issueId: issue.id, body: receiptComment(bound, via) })
        .returning({ id: issueComments.id });
      commentId = comment!.id;
      await tx.update(issues).set({ updatedAt: now }).where(eq(issues.id, issue.id));
      if (issue.assigneeAgentId !== bound.awaitedAgentId) notEligible = "assignee_changed";
      else if (issue.status === "backlog") notEligible = "issue_backlog";
      publish.push(await insertActivity(tx, {
        companyId: bound.companyId,
        actorType: "system",
        actorId: source,
        action: "issue.external_job_receipt",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier, waitId: bound.id, provider: bound.provider, projectSlug: bound.projectSlug,
          stage: bound.stage, jobId: bound.jobId, state: bound.receiptState, revision: bound.receiptRevision, correlatedBy: via,
          ...(bindingCommentId ? { bindingCommentId } : {}),
          commentId, awaitedAgentId: bound.awaitedAgentId, wake: notEligible ? "not_eligible" : "pending",
          ...(notEligible ? { wakeNotEligibleReason: notEligible } : {}),
        },
      }));
    }
    await tx.update(externalJobWaits).set({
      receiptCommentId: commentId, wakeStatus: notEligible ? "not_eligible" : "pending", wakeReason: notEligible, updatedAt: new Date(),
    }).where(eq(externalJobWaits.id, bound.id));
    return { publish, pendingWake: !notEligible, waitId: bound.id };
  }

  /**
   * Hand finished jobs of one project to the waits on it, by exact correlation
   * only. Idempotent: a receipt already bound to a consumed wait is skipped.
   */
  async function ingestReceipts(input: { companyId: string; provider: ExternalJobProvider; projectSlug: string; receipts: ExternalJobReceipt[]; source: string }) {
    const consumed: string[] = [];
    const result = await db.transaction(async (tx) => {
      const waits = await tx.select().from(externalJobWaits).where(and(
        eq(externalJobWaits.companyId, input.companyId), eq(externalJobWaits.provider, input.provider),
        eq(externalJobWaits.projectSlug, input.projectSlug), eq(externalJobWaits.status, "waiting"),
      )).orderBy(asc(externalJobWaits.createdAt)).for("update");
      // Jobs already bound to a wait of this project (open or consumed): a job consumes only the wait it is bound to.
      const bound = await tx.select({ id: externalJobWaits.id, jobId: externalJobWaits.jobId, stage: externalJobWaits.stage }).from(externalJobWaits).where(and(
        eq(externalJobWaits.companyId, input.companyId), eq(externalJobWaits.provider, input.provider),
        eq(externalJobWaits.projectSlug, input.projectSlug), sql`${externalJobWaits.jobId} is not null`,
      ));
      const boundTo = new Map(bound.map((b) => [`${b.stage}\u0000${b.jobId}`, b.id]));
      const publish: Publication[] = [];
      const wakeIds: string[] = [];
      for (const wait of waits) {
        let via: Via | null = null;
        let receipt: ExternalJobReceipt | undefined;
        let bindingCommentId: string | null = null;
        if (wait.jobId) {
          receipt = input.receipts.find((r) => r.id === wait.jobId && r.stage === wait.stage);
          if (receipt) via = "job";
        } else {
          if (wait.handoffToken) {
            receipt = input.receipts.find((r) => r.handoff === wait.handoffToken && r.stage === wait.stage);
            if (receipt) via = "handoff";
          }
          if (!receipt) {
            // A human board user's comment on this issue since the wait's window opened, naming exactly one job.
            const candidates = input.receipts.filter((r) => {
              if (r.stage !== wait.stage) return false;
              const owner = boundTo.get(`${r.stage}\u0000${r.id}`);
              if (owner && owner !== wait.id) return false;
              const launched = externalJobLaunchedAt(wait.provider, r.id);
              return launched !== null && launched.getTime() >= wait.notBefore.getTime();
            });
            if (candidates.length > 0) {
              const comments = await tx.select({ id: issueComments.id, body: issueComments.body }).from(issueComments).where(and(
                eq(issueComments.companyId, wait.companyId), eq(issueComments.issueId, wait.issueId),
                sql`${issueComments.authorUserId} is not null`, sql`${issueComments.authorAgentId} is null`,
                gte(issueComments.createdAt, wait.notBefore),
              ));
              const named = candidates.flatMap((r) => {
                const by = comments.find((c) => commentNamesJob(c.body, r.id));
                return by ? [{ receipt: r, commentId: by.id }] : [];
              });
              if (named.length === 1) {
                receipt = named[0]!.receipt;
                bindingCommentId = named[0]!.commentId;
                via = "operator_comment";
              } else if (named.length > 1) {
                logger.warn({ waitId: wait.id, jobs: named.map((n) => n.receipt.id) }, "external job wait: operator comments name more than one job; not binding");
              }
            }
          }
        }
        if (!receipt || !via) continue; // fail closed: no exact correlation, no consumption
        const owner = boundTo.get(`${receipt.stage}\u0000${receipt.id}`);
        if (owner && owner !== wait.id) continue; // the job is bound to another wait: it is that wait's, not this one's
        boundTo.set(`${receipt.stage}\u0000${receipt.id}`, wait.id);
        const done = await consume(tx, wait, receipt, via, input.source, bindingCommentId);
        consumed.push(wait.id);
        publish.push(...done.publish);
        if (done.pendingWake && done.waitId) wakeIds.push(done.waitId);
      }
      return { publish, wakeIds };
    });
    for (const p of result.publish) publishActivity(p);
    for (const id of result.wakeIds) await dispatchWake(id);
    return { consumed };
  }

  function holdRetryAt(now: Date, attempts: number, skip: WakeupSkip | null) {
    const lifts = skip?.tokenCeiling?.liftsAt ? new Date(skip.tokenCeiling.liftsAt) : null;
    if (lifts && !Number.isNaN(lifts.getTime()) && lifts.getTime() > now.getTime()) return lifts;
    const backoff = Math.min(HOLD_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), HOLD_BACKOFF_MAX_MS);
    return new Date(now.getTime() + backoff);
  }

  /**
   * Dispatch one matched wake, at most once, through every ordinary wake check.
   * A skip is persisted as `deferred` with its real reason and retry instant.
   */
  async function dispatchWake(id: string) {
    const now = new Date();
    const [claimed] = await db.update(externalJobWaits)
      .set({ wakeStatus: "dispatching", wakeAttempts: sql`${externalJobWaits.wakeAttempts} + 1`, wakeAttemptedAt: now, updatedAt: now })
      .where(and(
        eq(externalJobWaits.id, id),
        or(
          eq(externalJobWaits.wakeStatus, "pending"),
          and(eq(externalJobWaits.wakeStatus, "deferred"), lte(externalJobWaits.wakeNotBefore, now)),
          and(eq(externalJobWaits.wakeStatus, "dispatching"), lt(externalJobWaits.wakeAttemptedAt, new Date(now.getTime() - STALE_DISPATCH_MS))),
        ),
      ))
      .returning();
    if (!claimed) return;
    const key = externalJobWakeIdempotencyKey(claimed);
    const mark = (set: Partial<typeof externalJobWaits.$inferInsert>) =>
      db.update(externalJobWaits).set({ ...set, updatedAt: new Date() }).where(eq(externalJobWaits.id, id));
    /** The wake that got through earlier (a skipped request is an attempt, not a pickup). */
    const deliveredWake = async () => (await db.select({ id: agentWakeupRequests.id, status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.idempotencyKey, key), ne(agentWakeupRequests.status, "skipped")))
      .orderBy(desc(agentWakeupRequests.createdAt)).limit(1))[0];

    const earlier = await deliveredWake();
    if (earlier) {
      await mark({ wakeStatus: "queued", wakeupRequestId: earlier.id, wakeReason: earlier.status, wakeNotBefore: null });
      return;
    }
    const [issue] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId, hiddenAt: issues.hiddenAt })
      .from(issues).where(and(eq(issues.id, claimed.issueId), eq(issues.companyId, claimed.companyId)));
    const notEligible = !issue ? "issue_missing"
      : CLOSED.has(issue.status) ? "issue_closed"
        : issue.hiddenAt ? "issue_hidden"
          : issue.assigneeAgentId !== claimed.awaitedAgentId ? "assignee_changed"
            : issue.status === "backlog" ? "issue_backlog" : null;
    if (notEligible) {
      await mark({ wakeStatus: "not_eligible", wakeReason: notEligible, wakeNotBefore: null });
      return;
    }
    // A hold that outlasts a week stops retrying; the receipt comment is still on the issue.
    if (claimed.matchedAt && now.getTime() - claimed.matchedAt.getTime() > MAX_HOLD_MS) {
      await mark({ wakeStatus: "not_eligible", wakeReason: `hold_outlasted:${claimed.wakeReason ?? "unknown"}`, wakeNotBefore: null });
      return;
    }
    // One pickup: if another wake already started the agent on this issue since the receipt, stand down.
    const [pickedUp] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, claimed.companyId), eq(heartbeatRuns.agentId, claimed.awaitedAgentId),
      gt(heartbeatRuns.createdAt, claimed.matchedAt!),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${claimed.issueId}`,
    )).limit(1);
    if (pickedUp) {
      await mark({ wakeStatus: "superseded", wakeReason: `picked_up_by_run:${pickedUp.id}`, wakeNotBefore: null });
      return;
    }
    const externalJob = {
      provider: claimed.provider, projectSlug: claimed.projectSlug, stage: claimed.stage, jobId: claimed.jobId,
      state: claimed.receiptState, revision: claimed.receiptRevision, endedAt: claimed.receiptEndedAt?.toISOString() ?? null,
    };
    let skip: WakeupSkip | null = null;
    try {
      const run = await deps.heartbeat.wakeup(claimed.awaitedAgentId, {
        source: "automation",
        triggerDetail: "callback",
        reason: EXTERNAL_JOB_WAKE_REASON,
        idempotencyKey: key,
        requestedByActorType: "system",
        requestedByActorId: claimed.receiptSource,
        payload: { issueId: claimed.issueId, waitId: claimed.id, receiptCommentId: claimed.receiptCommentId, externalJob },
        contextSnapshot: {
          issueId: claimed.issueId,
          taskId: claimed.issueId,
          wakeReason: EXTERNAL_JOB_WAKE_REASON,
          wakeCommentId: claimed.receiptCommentId,
          externalJob,
        },
        onSkipped: (s) => { skip = s; },
      });
      const latest = (await db.select({ id: agentWakeupRequests.id, status: agentWakeupRequests.status, reason: agentWakeupRequests.reason })
        .from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key))
        .orderBy(desc(agentWakeupRequests.createdAt)).limit(1))[0];
      const held = skip as WakeupSkip | null;
      if (!held && latest && latest.status !== "skipped") {
        await mark({ wakeStatus: "queued", wakeupRequestId: latest.id, wakeReason: latest.status, wakeNotBefore: null });
        return;
      }
      // Skipped by a cap or hold (some holds write their skipped request without
      // the callback), or refused without a request: keep it, with the real
      // reason, for a retry through the same checks.
      const reason = held?.reason ?? (latest?.status === "skipped" ? latest.reason ?? "skipped" : run ? "no_wake_request" : "wake_not_accepted");
      const retryAt = holdRetryAt(new Date(), claimed.wakeAttempts, held);
      await mark({ wakeStatus: "deferred", wakeReason: reason, wakeNotBefore: retryAt, wakeErrorCount: 0 });
      logger.info({ waitId: id, reason, retryAt: retryAt.toISOString() }, "external job wait: wake deferred by a hold");
    } catch (err) {
      // A refusal is a hold, not an error: a budget block (written as a skipped
      // request, then thrown) or an agent that is paused or awaiting approval
      // (409). Keep it with its real reason and retry later through the same checks.
      const held = skip as WakeupSkip | null;
      if (held || (err instanceof HttpError && err.status === 409)) {
        const status = err instanceof HttpError ? (err.details as { status?: unknown } | undefined)?.status : undefined;
        const reason = held?.reason ?? (typeof status === "string" ? `agent_${status}` : "wake_refused");
        const retryAt = holdRetryAt(new Date(), claimed.wakeAttempts, held);
        await mark({ wakeStatus: "deferred", wakeReason: reason, wakeNotBefore: retryAt, wakeErrorCount: 0 });
        logger.info({ waitId: id, reason, retryAt: retryAt.toISOString() }, "external job wait: wake deferred by a hold");
        return;
      }
      const errors = claimed.wakeErrorCount + 1;
      logger.warn({ err, waitId: id, errors }, "external job wait: wake failed");
      await mark({ wakeStatus: errors >= MAX_WAKE_ERRORS ? "failed" : "pending", wakeErrorCount: errors, wakeReason: "wake_error" });
    }
  }

  /** Finish wakes a restart, a failure or a lifted hold left behind. Safe to run repeatedly and concurrently. */
  async function dispatchPendingWakes(opts: { limit?: number } = {}) {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - STALE_DISPATCH_MS);
    const rows = await db.select({ id: externalJobWaits.id }).from(externalJobWaits)
      .where(or(
        eq(externalJobWaits.wakeStatus, "pending"),
        and(eq(externalJobWaits.wakeStatus, "deferred"), lte(externalJobWaits.wakeNotBefore, now)),
        and(eq(externalJobWaits.wakeStatus, "dispatching"), lt(externalJobWaits.wakeAttemptedAt, staleBefore)),
      ))
      .limit(opts.limit ?? 50);
    for (const row of rows) await dispatchWake(row.id);
    return { attempted: rows.length };
  }

  /** Open waits by (company, project) for a provider: what the poller must read. */
  async function openWaitProjects(provider: ExternalJobProvider) {
    const rows = await db.select({
      companyId: externalJobWaits.companyId, projectSlug: externalJobWaits.projectSlug,
      notBefore: sql<Date>`min(${externalJobWaits.notBefore})`,
    }).from(externalJobWaits)
      .where(and(eq(externalJobWaits.provider, provider), eq(externalJobWaits.status, "waiting")))
      .groupBy(externalJobWaits.companyId, externalJobWaits.projectSlug);
    return rows.map((r) => ({ ...r, notBefore: new Date(r.notBefore) }));
  }

  async function recordPoll(input: { companyId: string; provider: ExternalJobProvider; projectSlug: string; error: string | null }) {
    await db.update(externalJobWaits).set({ lastPolledAt: new Date(), lastPollError: input.error, updatedAt: new Date() }).where(and(
      eq(externalJobWaits.companyId, input.companyId), eq(externalJobWaits.provider, input.provider),
      eq(externalJobWaits.projectSlug, input.projectSlug), eq(externalJobWaits.status, "waiting"),
    ));
  }

  async function listForIssue(companyId: string, issueId: string) {
    return db.select().from(externalJobWaits)
      .where(and(eq(externalJobWaits.companyId, companyId), eq(externalJobWaits.issueId, issueId)));
  }

  return { registerWait, bindJob, ingestReceipts, dispatchWake, dispatchPendingWakes, openWaitProjects, recordPoll, listForIssue };
}

/** What any company member may see. The handoff token is not in it: only the registrant and board users get it. */
export function publicWaitView(row: WaitRow) {
  return {
    id: row.id, issueId: row.issueId, awaitedAgentId: row.awaitedAgentId,
    provider: row.provider, projectSlug: row.projectSlug, stage: row.stage, jobId: row.jobId,
    notBefore: row.notBefore, status: row.status,
    receiptState: row.receiptState, receiptEndedAt: row.receiptEndedAt, receiptRevision: row.receiptRevision,
    matchedAt: row.matchedAt, receiptCommentId: row.receiptCommentId,
    wakeStatus: row.wakeStatus, wakeReason: row.wakeReason, wakeNotBefore: row.wakeNotBefore,
    lastPolledAt: row.lastPolledAt, lastPollError: row.lastPollError,
  };
}
