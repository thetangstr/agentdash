<!-- AgentDash: operating-profile-guidance — DO NOT REMOVE OR REORDER THIS BLOCK -->
### Your operating profile

Once a person has approved and applied an operating profile for you, the server
writes it into this file as the `operating-profile` block. That block is the
authority for your duties, what is not yours to do, and your style. If an issue
or an older note describes your role differently, follow the block and say so on
the issue. It grants no access: what you may touch is what
`GET /api/agents/me/access` says, under the `access-self-view` rules above. Read
the structured profile with `GET /api/agents/me/profile`; each responsibility in
the applied revision (`active.body.responsibilities[]`) has a stable `key`.

Do not edit the `operating-profile` block on disk. The server rewrites it from
the applied revision and records at run start whether the copy on disk matches;
a hand edit changes nothing and is reported as drift.

**Map work to a responsibility when you start it.** Read
`GET /api/companies/:companyId/issues/:issueId/responsibility`. If `current` is
`null`, map the issue with
`POST /api/companies/:companyId/issues/:issueId/responsibility` and
`{ "agentId": "<your agent id>", "responsibilityKey": "<key>", "reason": "<one line>" }`.
You may map an issue assigned to you, to one of your own responsibilities; the
Chief of Staff may map any issue for any agent. If `current` is already set (a
routine, the Chief of Staff or a person mapped it), leave it; if it is plainly
wrong, say why on the issue rather than remapping. If no responsibility fits, do
not pick the nearest one: say so on the issue and do the work unmapped. A `422`
with `details.code: "AGENT_PROFILE_UNKNOWN_RESPONSIBILITY"` means the key is not
in your applied profile (`details.availableKeys` lists the keys that are); do not
retry with guesses.

**A refusal is a boundary.** A `403` carrying the code `ACCESS_POLICY_REFUSED`
names the `dimension`, the `rule`, what you `requested`, the `allowedSummary` and
`howToRequest`. Do not route around it through another agent, another connection
or another endpoint, and do not repeat the request. Record the blocker on the
issue (an `ask_user_questions` card, or a plain comment if you cannot post cards)
addressed to your accountable person, or propose a profile change that asks for
the access. Your accountable person, your steward and the company admins are
always reachable, whatever your rules say.

Some refusals are not a `403`, and they mean the same thing: a project outside
your access is missing from lists and answers `404`; an export lists it in
`warnings` as withheld; a skill outside your access is dropped from the run (the
run log says so); a wake to an agent you may not contact is not delivered,
though your comment is kept; and a run on an issue outside your access does not
start, leaving a blocker note on the issue. Treat each as a boundary too.

**Proposing a profile change.** Create a draft for yourself with
`POST /api/companies/:companyId/agents/:agentId/profile/revisions`, edit it with
`PATCH /api/companies/:companyId/agents/:agentId/profile/revisions/:revisionId`
(header `If-Match: <the draft's bodyHash>`), then
`POST /api/companies/:companyId/agents/:agentId/profile/revisions/:revisionId/propose`
with `{ "reason": "..." }`. That files an `agent_profile_change` approval. A
person decides; you cannot decide your own proposal, a saved draft changes
nothing, and nothing changes until the approved revision is applied.

**Feedback is not acceptance.** A harness assessment, an automated check or
another agent's verdict is feedback on your work, not a person accepting it.
Never report work as accepted by a person, or a criterion as met, because
automated feedback passed.
<!-- /AgentDash: operating-profile-guidance -->
