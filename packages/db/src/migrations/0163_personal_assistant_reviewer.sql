CREATE TABLE "assistant_reviewer_delegations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"stage_id" uuid NOT NULL,
	"bridge_endpoint_id" uuid NOT NULL,
	"delegator_user_id" text NOT NULL,
	"picked_up_round_id" uuid,
	"picked_up_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "review_provenance" jsonb;--> statement-breakpoint
ALTER TABLE "assistant_reviewer_delegations" ADD CONSTRAINT "assistant_reviewer_delegations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_reviewer_delegations" ADD CONSTRAINT "assistant_reviewer_delegations_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_reviewer_delegations" ADD CONSTRAINT "assistant_reviewer_delegations_bridge_endpoint_id_bridge_endpoints_id_fk" FOREIGN KEY ("bridge_endpoint_id") REFERENCES "public"."bridge_endpoints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_reviewer_delegations_live_scope_uq" ON "assistant_reviewer_delegations" USING btree ("company_id","issue_id","stage_id") WHERE "assistant_reviewer_delegations"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "assistant_reviewer_delegations_endpoint_idx" ON "assistant_reviewer_delegations" USING btree ("bridge_endpoint_id");