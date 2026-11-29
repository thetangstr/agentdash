# Scoped personal assistant reviewer

The active human reviewer may delegate one issue's review stage to their own
approved bridge endpoint. The delegation identifies the company, issue, stage,
delegator and assistant endpoint. It grants no approval, publishing, hiring or
general task-mutation authority and can be revoked independently of the endpoint.

The standard issue dashboard exposes delegation and revocation. The existing
bridge exposes a review inbox, idempotent pickup, exact decision readback and
single-use confirmation. Accept and return use the canonical execution-policy
transition and PATCH transaction/effects path. Await-evidence leaves review
pending. Later human approval stages remain pending for their configured human.

Every readback pins the review round, policy, criteria, author identities,
document revision/body hashes and work-product evidence. A confirmation checks
the active reviewer, scope and exact pin after acquiring the company and issue
locks. Credential, membership, feature flag and delegation rows are rechecked
under locks. A stale, foreign, self-authored or revoked review writes nothing.
The decision audit identifies the assistant endpoint separately from the human
delegator; a transcript, free-text instruction or model claim supplies no go.

Legacy stages remain usable without delegation. On explicit delegation, a legacy
pending stage receives a server round id under its issue lock. Each resubmission
gets a new round id. Existing human acceptance/approval endpoints are unchanged.

## Implementation and validation

1. Add real HTTP/PostgreSQL regression tests for the missing scoped entry point.
2. Add additive migration 0163 and delegation schema; extend round-id parsing.
3. Implement bounded reviewer service using existing work-owner resolution,
   handle storage, execution transition and canonical PATCH acceptance/effects.
4. Add bridge tools and dashboard delegation control, with exact readback text.
5. Cover accept/return/await-evidence, human approval preservation, stale rounds,
   document/criteria changes, self/cross-company/revoked denial, retries and races.
6. Run focused checks, existing review/bridge/authority suites, typecheck/build;
   report actual entry-point and live-pilot gaps separately.

The HQ pilot is separate from source completion and requires independently
reviewed exact commits and the existing HQ safety gates. No release or customer
changes are authorized by this implementation plan.

Review follow-up: acceptance covers every submitted native document product
(`ready_for_review`, `approved`, `changes_requested`), including exact immutable
revision/body/creator witnesses. Unsupported or unresolved submitted evidence
stays visible and prevents acceptance; return/await-evidence remain usable.
The issue update lock plus immediate work-product issue FK serializes new
submissions with acceptance; existing products/revisions retain share locks.
Products submitted after commit are outside that acceptance and invalidate the
goal projection's exact live submitted-set match.

Reviewer replacement recovery: a canonical policy edit can retain a review stage
ID while changing the human participant. A freshly authenticated current reviewer
may explicitly delegate to their own approved endpoint, atomically revoking the
different former delegator's obsolete grant with a replacement audit. Same-human
endpoint replacement still requires an explicit revoke. No old scope is inherited.
