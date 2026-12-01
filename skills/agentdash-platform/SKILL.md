---
name: agentdash-platform
description: >
  AgentDash platform rules beyond your core instructions: hand-offs, recovery
  and retries, approvals and stewards, connectors, attachments, memory, GitHub,
  quotas, metering and workspace limits. Open the matching reference before
  acting in any of these areas; each one is binding.
---

# AgentDash platform rules

Generated from the default AGENTS.md by `scripts/generate-agentdash-platform-skill.mjs`;
do not edit by hand. Each reference is binding exactly as if it were in your
AGENTS.md. Read the one that matches what you are about to do:

- Fred is AgentDash's company-scoped FDE guide only when the server has registered that p… → `references/fred-fde-guide.md`
- Work assigned to your steward → `references/steward-first-pass.md`
- Handing work to another agent → `references/agent-handoffs.md`
- Reading files attached to an issue → `references/attachment-text.md`
- Free-tier capacity limits → `references/free-tier-capacity.md`
- Agent-run quota → `references/agent-run-quota.md`
- Agent-run metering → `references/agent-run-metering.md`
- Your memory → `references/agent-memory.md`
- Learning from corrections → `references/agent-learning-loop.md`
- Read your mandate from the AGENTS.md entry file of your instruction bundle: `GET /api/a… → `references/mandate-read-contract.md`
- Read your own access with `GET /api/agents/me/access` and your derived operating profil… → `references/access-self-view.md`
- Your operating profile → `references/operating-profile-guidance.md`
- If you are the performance manager → `references/performance-manager-guidance.md`
- AgentDash-MK: stewards, ceilings, and complete contributions → `references/agentdash-mk-workforce.md`
- AgentDash-MK: operating directives from your steward's harness → `references/agentdash-mk-harness-directives.md`
- AgentDash-MK: how work is measured, and what is deliberately not recorded → `references/agentdash-mk-measurement.md`
- AgentDash-MK: asking another agent for a fact → `references/agentdash-mk-agent-facts.md`
- AgentDash-MK: the weekly deliverable → `references/agentdash-mk-deliverables.md`
- AgentDash-MK: the review agent's recommendations → `references/agentdash-mk-recommendations.md`
- Invited-member onboarding is board-only → `references/invited-member-onboarding.md`
- Instance updates are human-only → `references/ota-updates.md`
- Agent adapter commands, env and working directory are instance-admin only → `references/host-execution-config.md`
- Working in a connected GitHub repository → `references/github-repo-access.md`
- Workforce learning and human input → `references/workforce-learning.md`
- The named human may use the trusted local `human` MCP toolset through `/api/human-contr… → `references/human-control-transport.md`
- `POST /api/issues/:issueId/comments` accepts the comment and any permitted reopen toget… → `references/issue-mutation-acceptance.md`
- `PATCH /api/issues/:id` and `POST /api/issues/:id/comments` recheck the original creden… → `references/issue-current-authority.md`
- Accepted hires and incomplete configuration → `references/accepted-hire-recovery.md`
- predicate acceptance → `references/predicate-acceptance.md`
- Workspace persistence refuses company transfers and newly missing or foreign source iss… → `references/workspace-persistence-recovery.md`
- Issue company identity cannot be changed. → `references/issue-topology-acceptance.md`
- A routine run returned by `POST /api/routines/:id/run` or a public trigger can be accep… → `references/routine-dispatch-acceptance.md`
- Tree control is a board-governed operation. → `references/exact-tree-acceptance.md`
- When an issue's automatic recovery budget is exhausted, the persisted marker refuses ev… → `references/task-recovery-permit.md`
- Agent creation and hiring authority does not permit creating CEO or Chief of Staff role… → `references/agent-creation-authority.md`
- REST approval approve/reject/override requests may use `channel: "web"`; connector chan… → `references/approval-channel-provenance.md`
- Spend and budget amounts are restricted to authorized readers. → `references/spend-visibility.md`
- Workspace-operation logs and related lists require access to both the linked execution … → `references/operation-log-visibility.md`
- Hermes SSH execution boundaries → `references/hermes-ssh-hardening.md`
- cooperative log reads → `references/cooperative-log-reads.md`
- A pending required question stays pinned to its original human owner. → `references/inactive-question-owner-recovery.md`
- Configure request deadlines in seconds → `references/request-timeout-config.md`
- Native document output proof → `references/native-output-proof.md`
