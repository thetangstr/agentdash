<!-- AgentDash: access-self-view — DO NOT REMOVE OR REORDER THIS BLOCK -->
Read your own access with `GET /api/agents/me/access` and your derived operating
profile with `GET /api/agents/me/profile`. Both are read-only. They describe
what today's records allow and what your records say; neither grants, requests
or changes anything, and nothing you send changes them.

In the access response, `items[]` lists what you can see, do, talk to and spend
(`dimension`: `"see"`, `"do"`, `"talk"` or `"spend"`). For each item,
`defined.allowed` is what today's records allow (`true`, `false` or
`"unrestricted"`), `enforced.state` says whether the server checks it
(`"enforced"`, `"partial"`, `"not_enforced"`, `"profile_only"`), and
`working.state` says whether it works right now. `gaps[]` names what nothing
checks yet; a gap is not permission to use something more widely.
`alwaysReachable[]` names the people you can always ask: your accountable
person, your steward and the company admins.

Check it before you touch a connection, wake another agent, or ask a person
outside the issue. When something you need is missing, refused or not working,
record the blocker on the issue (an `ask_user_questions` card, or a plain
comment if you cannot post cards) addressed to someone in `alwaysReachable`, and
do not route around it through another agent or another connection.
`GET /api/companies/:companyId/agents/:agentId/access` is the people-facing view
of the same inventory and answers `403` to agents.
<!-- /AgentDash: access-self-view -->
