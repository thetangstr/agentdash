import { sql } from "drizzle-orm";
import { pgTable, uuid, text, integer, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { agents } from "./agents.js";
import { issueComments } from "./issue_comments.js";

/**
 * One issue's one-use wait on a job in an external job system (first: Launch
 * Studio), and the receipt that consumed it.
 *
 * YARA-19 (2026-12-01): Lena's run was refused before Studio allocated a job
 * id, so the wait cannot name a job when it is registered. It is consumed only
 * by an exact correlation, never by timing: the job id given at registration,
 * the job id bound to the wait when the operator dispatches the job, or the
 * wait's private one-use `handoff_token` echoed back by the job system on the
 * job's receipt. Without one of those the wait is not consumed (fail closed),
 * so an unrelated operator job of the same stage can never be mistaken for it.
 * The receipt is read by HQ from Studio (`get_status` jobReceipts), so nobody
 * has to post a completion, and a missed notice or a restart is recovered by
 * the next read: the wait is durable and Studio keeps its job history.
 *
 * A wait belongs to its issue: deleting the company, issue or agent deletes
 * it, and deleting the receipt comment only clears the pointer.
 *
 * Matching posts one attributed receipt comment and marks the row; the
 * assignee wake is dispatched after commit and tracked here so a restart
 * finishes it without waking twice.
 */
export const externalJobWaits = pgTable(
  "external_job_waits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    /** The assignee the wait was registered for; the wake goes only to this agent, only while it is still the assignee. */
    awaitedAgentId: uuid("awaited_agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    /** The job system, e.g. `launch_studio`. */
    provider: text("provider").notNull(),
    projectSlug: text("project_slug").notNull(),
    stage: text("stage").notNull(),
    /** The exact job: given at registration, bound at dispatch, or set from an echoed handoff token. */
    jobId: text("job_id"),
    /** Private one-use correlation for a job dispatched before its id is known; echoed back on the receipt. */
    handoffToken: text("handoff_token"),
    /** A job launched before this instant cannot be bound to the wait (guards a mistaken bind). */
    notBefore: timestamp("not_before", { withTimezone: true }).notNull(),
    registeredByActorType: text("registered_by_actor_type").notNull(),
    registeredByActorId: text("registered_by_actor_id").notNull(),
    /** waiting | matched */
    status: text("status").notNull().default("waiting"),

    receiptState: text("receipt_state"),
    receiptEndedAt: timestamp("receipt_ended_at", { withTimezone: true }),
    receiptRevision: text("receipt_revision"),
    /** Where the receipt came from, e.g. `launch_studio:get_status`. */
    receiptSource: text("receipt_source"),
    matchedAt: timestamp("matched_at", { withTimezone: true }),
    receiptCommentId: uuid("receipt_comment_id").references(() => issueComments.id, { onDelete: "set null" }),

    /** pending | dispatching | deferred | queued | superseded | not_eligible | failed; null before the match. */
    wakeStatus: text("wake_status"),
    /** The real reason: the wake request status, the heartbeat's skip reason (e.g. token_ceiling), or why not eligible. */
    wakeReason: text("wake_reason"),
    /** A deferred wake is retried at or after this instant (the token ceiling's liftsAt, or a backoff for other holds). */
    wakeNotBefore: timestamp("wake_not_before", { withTimezone: true }),
    wakeAttempts: integer("wake_attempts").notNull().default(0),
    /** Errors only (a hold is not an error); the wake fails after a few in a row. */
    wakeErrorCount: integer("wake_error_count").notNull().default(0),
    wakeAttemptedAt: timestamp("wake_attempted_at", { withTimezone: true }),
    wakeupRequestId: uuid("wakeup_request_id"),

    lastPolledAt: timestamp("last_polled_at", { withTimezone: true }),
    lastPollError: text("last_poll_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // One-use: one open wait per issue, project and stage; registering again returns it.
    openWaitUq: uniqueIndex("external_job_waits_open_uq")
      .on(table.companyId, table.issueId, table.provider, table.projectSlug, table.stage)
      .where(sql`${table.status} = 'waiting'`),
    // A job consumes at most one wait.
    jobUq: uniqueIndex("external_job_waits_job_uq")
      .on(table.companyId, table.provider, table.projectSlug, table.stage, table.jobId)
      .where(sql`${table.jobId} is not null`),
    handoffTokenUq: uniqueIndex("external_job_waits_handoff_token_uq")
      .on(table.handoffToken)
      .where(sql`${table.handoffToken} is not null`),
    openByProjectIdx: index("external_job_waits_open_project_idx")
      .on(table.provider, table.companyId, table.projectSlug)
      .where(sql`${table.status} = 'waiting'`),
    issueIdx: index("external_job_waits_issue_idx").on(table.companyId, table.issueId),
    pendingWakeIdx: index("external_job_waits_pending_wake_idx")
      .on(table.wakeStatus)
      .where(sql`${table.wakeStatus} in ('pending', 'dispatching', 'deferred')`),
  }),
);
