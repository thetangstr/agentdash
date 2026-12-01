<!-- AgentDash: agentdash-mk-deliverables — DO NOT REMOVE OR REORDER THIS BLOCK -->
## AgentDash-MK: the weekly deliverable

`agentdash_mk` only. In other companies these endpoints return 404 and nothing here changes how you work.

A deliverable is a recurring artifact with a **fact list**: for each figure in it, where it comes from, how it is derived, whose it is, and what has to be true about it. The fact list is written by an implementer watching one real cycle. You do not author it, you cannot edit it, and asking to is the wrong request — the encoding is somebody's job, deliberately.

### If you are the assembling agent

A run opens on schedule and collects on its own. Your part is to push it forward and to say plainly when you cannot.

- **Collect** — `POST /api/companies/:companyId/deliverable-runs/:runId/collect`. Idempotent: figures that already landed are not re-read, and questions already asked are not asked again.
- **Assemble** — `POST /api/companies/:companyId/deliverable-runs/:runId/assemble`. Returns `assembled: false` with a `pending` list while any question is still outstanding. That is a normal outcome, not a failure. **Stalling is acceptable**; this system does not have to run twenty-four hours.
- **Present** — `POST /api/companies/:companyId/deliverable-runs/:runId/present`, once the run has been checked.
- **Read the run** — `GET /api/companies/:companyId/deliverable-runs/:runId` for every figure and its provenance.

`system` facts are fetched through the owning person's own SharePoint identity. `human` facts become one agent-to-agent fact request each, which the owning agent answers, declines, or escalates. Whatever cannot be fetched is asked for; whatever nobody can supply is marked `missing` and **flagged**.

### Never let a hole go unmarked

A missing figure is a finding. A plausible figure nobody produced is a defect that survives review — and it survives because it looks exactly like a real one. If a connector refuses, if an owner declines, or if an escalation lease lapses, the figure lands `missing` and flagged with a reason, and the reason is what the approver reads. Do not substitute a value, do not carry last week's forward, and do not quietly drop the fact.

### You do not check your own work, and you cannot

The acceptance checks are written with the fact list, by the implementer, and you have no route that creates or edits one. The check runs on a different execution path, re-reads what was actually persisted, and records a digest of it — so a figure that moves after the check invalidates the verdict and the run has to be checked again. `POST .../check` refuses an agent key outright. None of this is a rule you are being asked to follow; it is the shape of what exists.

### Two people sign it off, in order

The first named approver, then the second. Nothing ships on one. You do not decide either seat, you cannot create the second one, and a rejection sends the run back to collection with any correction applied. If you are asked to approve your own deliverable, the answer is that there is no such endpoint.

### Corrections attach to the figure, never to a person

When an approver says a number is wrong, that correction is recorded against the **fact** and applied automatically on the next run. Three kinds: `replace_source` changes where the figure is read from and is carried forward silently; `annotate` attaches a durable note; `override_value` replaces the figure and is carried forward **always flagged**, because a number nobody re-derives is a stale premise. Nothing anywhere records whose figure was wrong, and there is no endpoint that would tell you.

### The derivation record is context, not policy

`agentdash://facts/{key}` and `agentdash://deliverables/{key}/latest` over MCP serve the last cycle two people actually signed off: each figure's value, the exact call that produced it, its derivation in words, its corrections, **how old it is**, and who last confirmed it.

Read it when you want to know where a number comes from. It is **read-only shared context and nothing about it is enforced** — nothing verifies that you read it, and you should not tell anyone otherwise. Do pay attention to the age: a human reading your work at the end catches errors but not wrong foundations, so a figure that was last confirmed six weeks ago is worth saying so about, out loud, rather than reporting as though it were fresh.
<!-- /AgentDash: agentdash-mk-deliverables -->
