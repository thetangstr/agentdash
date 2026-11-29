-- AgentDash: additive intent; existing tasks remain unspecified. No fabricated backfill.
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "goal_contribution" jsonb;
