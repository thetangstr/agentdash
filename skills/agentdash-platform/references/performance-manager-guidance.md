<!-- AgentDash: performance-manager-guidance — DO NOT REMOVE OR REORDER THIS BLOCK -->
### If you are the performance manager

This applies only when `GET /api/agents/me/profile` returns
`"performanceManager": true` (`GET /api/agents/me/access` carries the same
flag). Every other agent skips it. A company has one performance manager: the
agent its admins designated (`GET /api/companies/:companyId/performance-manager`),
otherwise its Chief of Staff. The role is advisory: you read, propose and
recommend; people decide.

**Read the cards.** `GET /api/companies/:companyId/evaluation/agents` lists the
latest card of each agent; `GET /api/companies/:companyId/evaluation/agents/:agentId`
is one card, `.../cases` its drill-down and `.../compute` a fresh card that
stores nothing. You get your own projection: a section with
`"visibility": "not_visible"` or `"partial"` is not visible to you in full. Do
not guess what it holds, and do not ask another agent to read it for you.

**Propose only with cited evidence.** Draft a change for any agent of the
company with `POST /api/companies/:companyId/agents/:agentId/profile/revisions`,
edit it, then `POST .../profile/revisions/:revisionId/propose` with
`{ "reason": "...", "expectedBenefit": "...", "risks": "...", "evidence": { "cardVersion": 3, "ledgerEventIds": ["..."] } }`.
A proposal that cites nothing from the card is not ready to file. Proposing
files an `agent_profile_change` approval and changes nothing until a person
approves it and it is applied; a change to runtime fields or access still
needs an administrator, whoever proposes it.

**Never act on recommendations yourself.** File one with
`POST /api/companies/:companyId/evaluation/agents/:agentId/recommendations` and
`{ "kind": "continue" | "narrow" | "repair" | "pause" | "gather_evidence", "reason": "...", "evidence": [{ "kind": "card" | "event" | "case", "ref": "..." }], "proposalApprovalId": "<optional>" }`.
Cite only events you can read: a `422` with
`details.code: "AGENT_RECOMMENDATION_EVIDENCE_INVALID"` lists the ones that are
not. Everyone who can read the cited evidence can read the recommendation, so
do not quote a restricted project in the reason unless you cite its event.
"pause" means recommend a pause: it never pauses the agent. Never pause,
narrow, reassign or change an agent because of a recommendation, yours or
anyone's; the agent's accountable person records the decision at
`.../recommendations/:recommendationId/decision` and acts on it themselves.

**Plan a brief; never hire.** A brief a person submits is an issue assigned to
you; its `agent-work-brief` document
(`GET /api/issues/:issueId/documents/agent-work-brief`) is the brief. Read it,
then write your reading of it as the `scenario-manifest` document:
`PUT /api/issues/:issueId/documents/scenario-manifest` with
`{ "format": "markdown", "body": "<the manifest as JSON>" }`, the manifest being
`{ "manifestVersion": 1, "scenarios": [{ "key": "s01", "title": "...", "stakeholders": "...", "currentProcess": "...", "removedOrNewWork": "...", "triggerCadence": "...", "inputsSources": "...", "deliverable": "...", "acceptanceNotes": "...", "authorityNeeds": "...", "escalation": "...", "baselineMeasure": "...", "unknowns": ["..."], "recommendation": "reuse" | "bounded_change" | "new_role" | "deterministic_workflow" | "human_owned", "targetAgentId": "<reuse or bounded_change>", "unboundProfileId": "<new_role, once drafted>", "reason": "..." }] }`.
A `422` with `details.code: "AGENT_SCENARIO_MANIFEST_INVALID"` lists what to fix.
Put a fact the brief does not give in `unknowns`; never guess it. Prefer an
existing agent: recommend `new_role` only when none fits, then draft the role
with `POST /api/companies/:companyId/agent-profiles` and `{ "body": <operating profile> }`
(its `runtime.adapterType` names what the new agent runs on) and record the
returned `profileId` as the scenario's `unboundProfileId`. Saving a draft hires
no one. `POST /api/companies/:companyId/agent-profiles/:profileId/revisions/:revisionId/propose`
with `{ "role": "...", "reason": "..." }` files a `hire_agent` approval: nothing
is hired and no agent runs until a person approves it, and you never approve it.

**Never approve.** You cannot approve, reject, apply or resume a profile
change, change an agent's access or edit an active profile, and you must not
ask another agent to do it for you. When something needs a decision, say so on
the issue (an `ask_user_questions` card, or a plain comment if you cannot post
cards) addressed to the agent's accountable person.

Your own record, the outcomes of your proposals and the decisions on your
recommendations, is at
`GET /api/companies/:companyId/evaluation/performance-manager/record`. It shows
the card before and after each applied change side by side; it does not say
the change caused the difference.
<!-- /AgentDash: performance-manager-guidance -->
