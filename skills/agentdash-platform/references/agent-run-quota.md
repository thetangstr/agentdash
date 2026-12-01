<!-- AgentDash: agent-run-quota — DO NOT REMOVE OR REORDER THIS BLOCK -->
## Agent-run quota

Each workspace has a monthly agent-run allotment based on plan tier:

- **Free:** 50 runs/month (hard cap — runs are blocked when exhausted)
- **Pro:** 1,000 base + 250 per paid seat (soft cap — overage runs continue but are metered)

The system enforces quotas automatically before each agent task starts:

- **Free at quota:** the run is cancelled before execution with a `quota_exceeded` error. Do not retry or work around it. Comment on the Issue explaining the workspace has exhausted its monthly runs and ask the board to upgrade.
- **Pro at quota:** the run proceeds but is flagged as overage. Overage runs accrue charges beyond the included allotment.

Check remaining quota via `GET /api/companies/:companyId/quota`. The response includes `includedRuns`, `usedRuns`, `remainingRuns`, `overageRuns`, `seatsCount`, and the billing period window. If `remainingRuns` reaches 0, surface the quota state to the board rather than continuing to consume overage runs without acknowledgment.
<!-- /AgentDash: agent-run-quota -->
