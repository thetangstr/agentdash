CREATE TABLE "external_job_waits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"awaited_agent_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"project_slug" text NOT NULL,
	"stage" text NOT NULL,
	"job_id" text,
	"handoff_token" text,
	"not_before" timestamp with time zone NOT NULL,
	"registered_by_actor_type" text NOT NULL,
	"registered_by_actor_id" text NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"receipt_state" text,
	"receipt_ended_at" timestamp with time zone,
	"receipt_revision" text,
	"receipt_source" text,
	"matched_at" timestamp with time zone,
	"receipt_comment_id" uuid,
	"wake_status" text,
	"wake_reason" text,
	"wake_not_before" timestamp with time zone,
	"wake_attempts" integer DEFAULT 0 NOT NULL,
	"wake_error_count" integer DEFAULT 0 NOT NULL,
	"wake_attempted_at" timestamp with time zone,
	"wakeup_request_id" uuid,
	"last_polled_at" timestamp with time zone,
	"last_poll_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_job_waits" ADD CONSTRAINT "external_job_waits_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_job_waits" ADD CONSTRAINT "external_job_waits_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_job_waits" ADD CONSTRAINT "external_job_waits_awaited_agent_id_agents_id_fk" FOREIGN KEY ("awaited_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_job_waits" ADD CONSTRAINT "external_job_waits_receipt_comment_id_issue_comments_id_fk" FOREIGN KEY ("receipt_comment_id") REFERENCES "public"."issue_comments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "external_job_waits_open_uq" ON "external_job_waits" USING btree ("company_id","issue_id","provider","project_slug","stage") WHERE "external_job_waits"."status" = 'waiting';--> statement-breakpoint
CREATE UNIQUE INDEX "external_job_waits_job_uq" ON "external_job_waits" USING btree ("company_id","provider","project_slug","stage","job_id") WHERE "external_job_waits"."job_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "external_job_waits_handoff_token_uq" ON "external_job_waits" USING btree ("handoff_token") WHERE "external_job_waits"."handoff_token" is not null;--> statement-breakpoint
CREATE INDEX "external_job_waits_open_project_idx" ON "external_job_waits" USING btree ("provider","company_id","project_slug") WHERE "external_job_waits"."status" = 'waiting';--> statement-breakpoint
CREATE INDEX "external_job_waits_issue_idx" ON "external_job_waits" USING btree ("company_id","issue_id");--> statement-breakpoint
CREATE INDEX "external_job_waits_pending_wake_idx" ON "external_job_waits" USING btree ("wake_status") WHERE "external_job_waits"."wake_status" in ('pending', 'dispatching', 'deferred');