---
title: "Phisys — M2 Manual sleep verification and revoke"
created: "27-11-26 12-15-26"
updated: "30-11-26 13-45-27"
timezone: Europe/Moscow
version: 0.1.5
commit: "docs(plan): record verification merge"
status: complete
---

# M2 — Manual sleep verification and revoke

[PR #18](https://github.com/ipastin/phisys/pull/18) merged on 28-11-26. [Main at `1eeee613`](https://github.com/ipastin/phisys/commit/1eeee613de434a6cd79948cd29542222d8c7c6c5) passed [CI #93](https://github.com/ipastin/phisys/actions/runs/46179332641) using synthetic fixtures. The plan records the original scope and validation history.

## Goal and authorization

Let an authenticated owner explicitly confirm or revoke a specific current Manual
`sleep_duration` revision. A complete verified series can reach `sufficient`
Quality through the existing analytics reader. Meaningfulness remains `held`.

On 27-11-26 the owner approved variant A, then approved server-side Supabase Auth
verification and one active server-owned `(issuer, subject) → personId` binding,
with implementation, synthetic DB acceptance and a separate draft PR. The
approval covers this slice. Step 14, merge, deploy and live provisioning have
separate authorization. 0.5 h remains a hypothesis for separate calibration.

On 27-11-26 the owner authorized the rollback correction in draft PR #18
after [CodeRabbit review](https://github.com/ipastin/phisys/pull/18#discussion_r4719987751)
of `6e0d51c43a16a33cde9f2d8f3e4743f3dec88f6e`. The correction covers
migration 0003 down, a synthetic DB regression and refreshed checks.

## Context and sources

- Repository `ipastin/phisys`. Verified main and branch base
  `3679cc0e206c5b6e8ec6e56f0c696e25a6121663` with partial A13 from
  [PR #17](https://github.com/ipastin/phisys/pull/17).
  Implementation branch `codex/m2-sleep-manual-verification`.
- [Current source index](../../docs/SOURCE_OF_TRUTH.md). The [Project Spec v0.4.0](https://github.com/ipastin/phisys/tree/3679cc0e206c5b6e8ec6e56f0c696e25a6121663/docs/project-spec/v0.4.0) used for this implementation covers
  `03 DATA MODEL` §§4, 11, 13, `04 ANALYTICS` §§16–18, `09 CONNECTORS` §14,
  `11 IMPLEMENTATION` §§2, 6, Steps 12–15 and `12 EVALS` A13/A17/A20.
  ADR-018, ADR-077, ADR-100, ADR-130–132 apply.
- Supabase Auth is in the target stack. Baseline main has no live auth adapter,
  account-to-person mapping or application server. `withPerson` enforces the
  supplied scope at the DB boundary. The verification service resolves ownership
  before entering that scope. The public server-side factory uses a configured
  Supabase Auth project and publishable key to validate an access token.

## Scope and invariants

- Server verifies the access token with the configured project, resolves one
  active account link and derives the person scope. Mapping provisioning is a
  privileged operation. The verification role can resolve its authenticated
  subject and cannot create, update or remove bindings.
  The server checks the subject and delegation claim on the same token that
  Supabase accepted, before opening a database connection. A token containing
  `client_id` cannot perform any self-only operation.
  A valid `session_id` and a positive personal-session result from the Auth
  server are required even when `client_id` is absent.
- A preview identifies the current Canonical revision, displayed value and
  local date, and ordered active Raw supports. Confirm/revoke is a separate
  explicit operation scoped to that revision. Owner link, current fact and
  audit/status mutation are checked in one transaction.
- Store the append-only decision, actor, version, revision and Raw support
  references. An accepted correction or support mutation invalidates the old
  preview. Revoke preserves the fact and provenance and returns it to
  `unverified`. A successful revoke consumes the submitted revision even if the
  current status is already unverified. Only the current Manual sleep slice can
  acquire `user_verified`.
- Preserve person RLS, minimal analytics grants, Canonical → Raw → Source,
  read-only analytics and one 35-date Meaningfulness read. Preserve the
  14-date Step 12.1 entrypoint, T1, D1 and `knowledgeAsOf: unavailable`.
  No positive promotion, user-facing claims, UI or external routes in this slice.

## Files and milestones

1. Add database migration 0003 for owner bindings, restricted verification
   grants, fact revision and append-only decision evidence. Wire the existing
   migration entrypoint and disposable DB migration check.
2. Expose the server-side verification service from the database backend
   package. Use the existing active provenance semantics for the new revision
   read. Keep token and authentication metadata out of health facts and logs.
3. Update the existing ingestion branches that change the Raw support of a
   current Manual sleep fact. Serialize with confirmation through the fact row.
4. Exercise the supported imports, verification and analytics from synthetic
   DB tests. Verify lint, format, typecheck, unit, architecture and build.
   Push the branch, open a draft PR, then verify Actions on the exact PR head.
5. Exercise migration 0003 down as a schema owner without `BYPASSRLS`.
   Reset the audited status before removing the audit table and restore
   `FORCE ROW LEVEL SECURITY` on `health.fact` before commit.

## Validation and acceptance

Run from the repository root. Commands are `pnpm lint`, `pnpm format:check`,
`pnpm typecheck`, `pnpm test`, `pnpm build` and
`M1_DISPOSABLE_DB=1 DATABASE_URL=<disposable PostgreSQL 16> pnpm test:db`.
Also check `git diff --check` and the PR Actions workflow.

- Synthetic authenticator exercises the configured server validation request.
  Denied tokens and missing, disabled or foreign bindings have no write effects.
  Verify isolation from Raw payload and read-only analytics grants.
- Standard Manual writes supply 28 reference and 7 current dates. Before
  confirmation they are unverified. After owner confirmation, expect
  `sufficient`, signed descriptive D1, A13 evidence, sorted support and `held`.
  Verify one analytics read and one shared T1 instant.
- Confirm/revoke replays are idempotent. A new Raw version with the same value,
  a changed value, a removed support, and a stale preview never carry forward
  an old confirmation. An old command cannot restore a revoked fact.
- A mock Supabase response returns the same owner profile for a direct token
  and a delegated token. Only the direct token can enter the DB path.
- A stored OAuth session is denied before a DB connection even when its token
  omits `client_id`. A personal session works with the OAuth server disabled.
  Missing session identity, older Auth versions and unknown probe results fail
  closed.
- A pending confirm reaches the DB after revoke has consumed its preview.
  The fact remains unverified and an exact revoke retry adds no second event.
- A PostgreSQL constraint forces the status write to fail after the audit
  insert. The audit row, fact status and revision roll back together.
- Migration 0003 down completes under the synthetic schema owner without
  `BYPASSRLS`. The audited fact becomes `unverified`. The prior verified
  fact and both Raw origins remain. Assert that the audit table is removed,
  `health.fact` has RLS enabled and forced, and the earlier domain and
  analytics grants remain. The verifier's update grant is revoked as before.

## Progress and decisions

- [x] 27-11-26 12-15-26 — verified main, created the separate branch and
  recorded the approved trust boundary.
- [x] 27-11-26 12-32-45 — implementation
  `660db2e604456218c16197e8c4d2a699883c2c50`. Migration, server entrypoint
  and revision-aware ingestion covered by local acceptance.
- [x] 27-11-26 12-32-45 — from repository root, implementation tree
  `660db2e604456218c16197e8c4d2a699883c2c50`: lint, format, typecheck,
  build, unit and architecture tests, and `git diff --check`: `pass`.
  `pnpm test:db` with `M1_DISPOSABLE_DB=1` and disposable PostgreSQL 16:
  `pass`, 31 tests. Verification-specific evidence is in
  [the analytics DB suite](https://github.com/ipastin/phisys/blob/660db2e604456218c16197e8c4d2a699883c2c50/packages/analytics/test/integration.test.ts)
  and [the migration DB suite](https://github.com/ipastin/phisys/blob/660db2e604456218c16197e8c4d2a699883c2c50/packages/database/test/integration.test.ts).
- [x] Draft [PR #18](https://github.com/ipastin/phisys/pull/18).
  [CI #86](https://github.com/ipastin/phisys/actions/runs/45975009751) passed
  on the pre-review head `162365c4c8cb76a37ab6cf4226a48809a02d86d2`.
- [x] 27-11-26 13-10-37 — the owner authorized both review fixes and rollback
  coverage. Implementation `98deae8e373994e5a44b5192c4f25914a2f902d5` passed
  lint, formatting, typecheck, unit and architecture tests, build, diff check
  and 34 DB tests on disposable PostgreSQL 16 from the repository root.
- [x] [CI #87](https://github.com/ipastin/phisys/actions/runs/45980167780) passed
  on `fa40d45d6679eeef8cc292a9d599366b501989ae`. Owner review found that a
  Supabase Custom Access Token Hook can omit `client_id`.
- [x] 27-11-26 15-56-30 — owner authorized the stored-session fix.
  Implementation `88e2d392974174e71e749057dc08b9fbf1a1aa87` passed lint, formatting,
  typecheck, unit and architecture tests, build, diff check and 36 DB tests
  on disposable PostgreSQL 16 from the repository root.
- [x] [CI #90](https://github.com/ipastin/phisys/actions/runs/46003089899) passed
  on `6e0d51c43a16a33cde9f2d8f3e4743f3dec88f6e`. CodeRabbit then found the
  migration owner could roll back the schema while leaving an audited fact
  `user_verified`.
- [x] 27-11-26 16-47-22 — rollback correction `df9de20b0dfbfd5f12d4c3c11ede925f77311d14`.
  From the repository root, the focused disposable PostgreSQL 16 regression
  failed on the previous SQL with the audited fact still `user_verified`.
  After the fix, `pnpm test:db` with `M1_DISPOSABLE_DB=1` on a fresh
  disposable database passed all 37 tests. `pnpm lint`, `pnpm format:check`,
  `pnpm typecheck`, `pnpm test` (102 unit, 19 architecture, and build),
  and `git diff --check` passed. Local Node was `24.17.0` with pnpm `12.13.0`.
- The final pre-merge head was `608874997a2e5e9cbe92d1af6ebe02939270cfe2`.
  See the [PR discussion](https://github.com/ipastin/phisys/pull/18) for the draft review and checks.

Use a narrow server role and the configured Auth project over a request-supplied
identity or a test-only authority. The role shares the fact row lock with
ingestion. An incrementing revision prevents a preview from becoming valid
again when support changes and later returns to the same set.
A successful revoke consumes the revision so a pending confirm cannot apply.
The Auth server verifies the token and profile. The adapter checks its stable
version through Auth `/health` and uses the same token on the read-only
`/user/oauth/grants` route. From
[Auth v2.198.0](https://github.com/supabase/auth/releases/tag/v2.198.0),
[the route's middleware](https://github.com/supabase/auth/blob/v2.198.0/internal/api/api.go#L277-L281)
[checks the stored session](https://github.com/supabase/auth/blob/v2.198.0/internal/api/auth.go#L17-L28)
before evaluating the OAuth feature flag. The exact versioned
`feature_disabled` result on this route is sufficient for a personal session
when the OAuth server is disabled. An ordinary 404 is unavailable.
This uses project publishable-key access and avoids privileged session-table
access or a custom token hook.

Forced RLS normally applies to the table owner. The down migration temporarily
clears `FORCE` on the two tables its reset reads, inside the existing transaction.
RLS stays enabled and the DDL locks last through commit. The fact table regains
`FORCE` before the audit table is dropped. The existing grants and revocations
remain in their original scope.

The backend creates `createSleepVerificationService(pool, { projectUrl, publishableKey })`
with a pool authorized to assume the verifier role declared by [migration 0003](../../packages/database/migrations/0003_up.sql). It calls
`getRevision(accessToken, factId)` to obtain the preview, then explicitly calls
`confirm` or `revoke` with the token and `{ factId, revision }`.
An active link in `identity.person_owner` is provisioned by an authorized
operator. The issuer key is the configured HTTPS project origin plus `/auth/v1`.
The adapter uses the Supabase Auth user endpoint used by
[`getUser(token)`](https://supabase.com/docs/reference/javascript/auth-getuser).

## Recovery, open questions and outcomes

An interrupted or failed decision transaction rolls back evidence and effective
verification together. Request retries can return the already-committed state for
the same command. A stale revision requires a new preview. Migration rollback
is for disposable DB verification and removes its own verification projections.
Live Supabase provisioning, version verification and account validation are
`not_run`. The configured project must consistently serve a supported stable
Supabase Auth v2 release at or above v2.198.0. If the live project is older,
upgrading or replacing its Auth configuration requires an owner decision before
activation.
The Auth HTTP boundary was exercised with synthetic user responses, including
anonymous, delegated and rejected tokens. The role tests used PostgreSQL, with
the verification service producing `user_verified`. The migration regression
seeds synthetic statuses directly to exercise rollback of existing data.
The merged slice covers owner confirmation and revocation. Meaningfulness remains
`held`. Exact Manual comparison is a separate [draft PR #21](https://github.com/ipastin/phisys/pull/21). Step 14 and production activation remain future work.
