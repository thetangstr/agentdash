# Explicit task contribution and evidence

AgentDash already links tasks to goals and stores acceptance criteria and review
records. This change makes the reason for a new task's link visible in the normal
dashboard and confirmed assistant bridge, without treating activity as business
success or replacing the existing intake, review or evaluator mechanisms.

## Contract and compatibility

- Add nullable `issues.goalContribution`: `{ mode: "linked" | "unlinked", rationale }`.
  Existing null rows and old clients remain visibly legacy/unspecified. No backfill
  invents rationale. New dashboard/bridge assignments provide an explicit choice.
- Linked intent needs a same-company goal and rationale. Unlinked intent needs a
  reason and has no inferred goal. Explicit intent survives unrelated PATCHes;
  changing a linked goal requires a fresh rationale in the same write.
- Validate through the existing issue topology and current-authority transactions.
  Company visibility, assignments, approval and exact bridge readback gates remain.
- The task read projection shows its goal chain through the company root, existing
  DoD and current document acceptance evidence. Incomplete/cyclic/foreign ancestry
  fails closed. Root company goal represents existing vision; no parallel vision
  database is introduced.
- Verified contribution counts unique tasks with current document revision proof
  and independent acceptance. Author status, a mutable DoD checkbox, generic
  approval or merged work-product status alone cannot certify contribution.
  Verified contribution and recorded goal metrics/status are separate fields.

## Test-first execution

1. Add regression cases for explicit unlinked vs legacy fallback, missing rationale,
   foreign goals, changed links and compatibility; observe RED, then extend shared
   contracts, issue schema and canonical writes. Add additive migration 0164.
2. Add real-database tests for goal ancestry, current accepted revision, missing and
   self-review evidence, unique task rollups and tenant isolation; observe RED then
   implement one shared read service used by dashboard and bridge.
3. Wire the dashboard task dialog/detail and goal detail; add focused UI tests and
   browser exercise through the normal dialog. Extend bridge propose/readback/
   confirm/read to carry the same contribution and acceptance criteria, preserving
   legacy handles and existing human confirmation.
4. Run focused tests, package typechecks/build and required repository checks;
   document exact limitations. Independent review and HQ admission belong to the
   parent engineering lane. No release, tag or live customer mutations here.

## Review focus

- Legacy null is unknown, never silently converted to an asserted contribution.
- Changing the project cannot move an explicit goal without a new rationale.
- No foreign goal/parent/document appears in projections or rollups.
- Duplicate products/reviews/ancestor paths count an issue once.
- Accepted document heads that changed, and self-authored approvals, never count
  as independently verified current completion.

## Local verification boundary

- Workspace typecheck and build passed; focused schema, authenticated HTTP,
  registered MCP, visibility, review, fallback and UI tests passed (247 checks).
- The standalone connector suite passed (214 checks). The isolated dashboard
  browser test exercised normal task creation, rationale, criteria, lineage and
  the separate contribution rollup. No provider or customer work was invoked.
- API reference drift, architecture and forbidden-content checks passed.
- Assistant proof must cover the current submitted document-product set and
  immutable revision rows, the current criteria digest and a completed review
  stage. Missing, unsupported, new or changed evidence makes the result unknown.
  Shared accountability is disclosed separately from actual author identity.
- The standalone migration is covered by fresh database HTTP tests. Combined
  migration ordering and the real assistant review-to-contribution journey are
  integration checks, not claims made by the standalone projection fixture.
- Live HQ admission, installed connector upgrades, independent review and the
  broader repository suite remain separate verification stages.

## Corrective review pass

Independent review reproduced a new submitted document leaving manual completion
verified, and mutable product metadata redirecting a prior manual acceptance to a
never-reviewed document. Both were first captured as failing authenticated HTTP
regressions. New manual proof uses one immutable server closure with complete
product scope and exact document/revision/content/creator bindings. Legacy
product-only audits remain unknown; human acceptance authority is unchanged.

A query-count regression also reproduced 14 reads for one completed task growing
to 32 for four. The corrected endpoint filters visible descendant IDs in SQL,
selects only projection fields, batches current submitted products and immutable
heads, and aggregates invalidation times. Current proof query count stays fixed
as tasks and historical revision rows are added; no persistent cache is added.
