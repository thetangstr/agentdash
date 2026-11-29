import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { bridgeEndpoints } from "./bridge_endpoints.js";

// AgentDash: a delegation is narrower than the existing endpoint credential.
// Only one human review stage of one issue is delegated; approvals never are.
export const assistantReviewerDelegations = pgTable("assistant_reviewer_delegations", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id),
  issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
  stageId: uuid("stage_id").notNull(),
  bridgeEndpointId: uuid("bridge_endpoint_id").notNull().references(() => bridgeEndpoints.id),
  delegatorUserId: text("delegator_user_id").notNull(),
  pickedUpRoundId: uuid("picked_up_round_id"),
  pickedUpAt: timestamp("picked_up_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  liveScope: uniqueIndex("assistant_reviewer_delegations_live_scope_uq")
    .on(table.companyId, table.issueId, table.stageId).where(sql`${table.revokedAt} is null`),
  endpoint: index("assistant_reviewer_delegations_endpoint_idx").on(table.bridgeEndpointId),
}));
