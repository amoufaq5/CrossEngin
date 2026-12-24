# ADR-0610: A company erasure reaches its members, and signs what it examined

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Deciders** | CrossEngin maintainers |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0316, ADR-0319, ADR-0320, ADR-0324, ADR-0328, ADR-0329, ADR-0330, ADR-0335, ADR-0350, ADR-0351, ADR-0363, ADR-0458, ADR-0486, ADR-0547 |

## Context

Two register items in CLAUDE.md describe what a completed company deletion leaves behind.

**P2.5.** `meta.users` carries no `tenant_id`, so the shared-table erasure never reached it. A
deletion erased every membership row of the company and left each member's row in place: email,
display name, phone number, credential hash, last sign-in. The proof said nothing about them. So a
person who belonged only to the deleted company kept their contact details on the platform with
nothing pointing at them any more, and nothing in the signed record admitted it.

**P2.11** named five residuals in the deletion proof:

1. A company's **own** records cannot be retained under a statutory obligation; both retention sets
   are constants over `META_TABLES`.
2. There is a **write window** between the confirm-absence pass and the commit, in which another
   session could insert a row for the tenant; the tenant row was retired only after the commit.
3. **Which tables were examined** was in no digest, so a proof over every table and a proof over
   twelve hashed alike.
4. A deployment that moved from `--store pg-columns` to `--store pg` kept its old entity tables,
   still holding rows, and nothing censused them: on `pg` the erasure had no targets, so the census
   asked about no schema.
5. A tampered tombstone's paging `sev1` re-declared on every tick once a person closed it, because
   the escalator asks only for an *open* incident; the only way out was hand-written SQL against an
   append-only table.

## Decision

**P2.5 — members the company leaves behind.** Inside the deletion's transaction, after the shared
and schema erasures, every user who had a membership in the deleted company is looked at again:

- a user who still holds a membership row in any other company, of any status, is kept untouched;
- the executor and the approver of the deletion are kept (their ids are on the proof itself);
- every other such user is deleted, with their phone-verification rows;
- where the delete is refused by a foreign key — a retained record such as a compliance attestation
  or an access-review decision names them, `ON DELETE RESTRICT` — the row is **anonymised** instead:
  email becomes `erased+<id>@erased.invalid`, name, phone, credential and locale are cleared, status
  becomes `deleted`, and the session epoch is advanced. The row stays only so the retained record
  still points at something, and it no longer says who the person was.

Each delete runs under its own savepoint, so a `23503` rolls back that one statement and leaves the
transaction usable; any other error propagates and rolls back the whole deletion. The users are
locked (`SELECT … FOR UPDATE`, ordered by id) and their remaining memberships read under that lock,
so a membership granted in another company concurrently either commits first and keeps the user, or
waits. The proof names `meta.users` and `meta.user_phone_verifications` among the erased tables
with the row counts, so the signed record now says this happened.

The rule is ADR-0335's actor rule read from the other side: a column recording who performed an act
is a record of the past, so a retained record naming a person keeps their row; it does not keep what
identified them.

**P2.11, residual by residual.**

1. **Not closed.** Retaining a company's own records needs a per-entity retention declaration in the
   manifest: a kernel field, its validation, the designer's spec, an exclusion in the erasure plan and
   a row predicate on the document store, plus an attestation shape for it. ADR-0330 forbids a list
   the caller supplies, so there is no small version. It stays a stated limit, and the boot line
   already says so.
2. **Closed for every table that references the tenant row; open for column-store entity tables.**
   The transaction now takes `SELECT … FOR UPDATE` on the `meta.tenants` row before anything else,
   and retires it to `deleted` inside the same transaction, after the tombstone is written. A row
   lock blocks every insert into a table whose foreign key references that row (the insert takes
   `FOR KEY SHARE`), so for the whole of `meta.*` — including `meta.operate_entity_records`, where
   `--store pg` keeps records — no concurrent insert can land between the confirm-absence pass and
   the commit. `fromState` is read from the locked row before the retire, so the proof's source
   state is still the real one. The column store's entity tables carry no foreign key to
   `meta.tenants`, so the lock does not reach them; there the tenant-status gate (pending_deletion
   is read-only) is the remaining fence.
3. **Closed.** The proof's content manifest is now `crossengin.tombstone.content.v5`, signing
   `erasureCoverage: {examinedTables, retainedTables}` — both sorted, unique, schema-qualified and
   disjoint. It is a new tag and not an edit, per ADR-0351: `PROOF_VERSION_COVERAGE` gained an
   `erasureCoverage` member so v1–v4 keep their meaning, and the version and the field are paired in
   both directions. The `proof_version` CHECK admits `'v5'`; on an un-upgraded database the catalog
   survey refuses to start a deployment that declares deletion capabilities, printing the `ALTER`,
   rather than letting the proof's `INSERT` fail inside a deletion.
4. **Closed.** The erasure input carries the declared column-store schema (`declaredSchema`) apart
   from the targets, and the census asks about it even when there are no targets. On `--store pg`
   with leftover column-store tables a deletion is refused `boot_schema_table_undeclared` before
   anything is destroyed, naming the tables and the store switch as the likely cause.
5. **Closed.** An auto-declared deletion-evidence incident records a fingerprint of the finding it
   was declared for (the evidence's defects, sorted; for the sweep, its stall kind). Before declaring,
   the escalator asks the declarer for the latest **ended** incident for the episode
   (`findLatestEnded`, optional on the seam). If that incident is `closed` — which nothing automated
   can reach — and carries the same fingerprint, the pass answers `acknowledged`: no declaration, no
   page, no audit row. A changed finding declares again. A `cancelled` incident does not count,
   because the declarer's own close-out on recovery writes `cancelled`, so a finding that went away
   and came back after a person's close is declared again.

**Grants.** The eraser role (ADR-0458) needs new privileges, all column-scoped where the table holds
identifying data: `UPDATE (status, updated_at)` on `meta.tenants` (a row lock needs an `UPDATE`
privilege on a column); `SELECT (id, session_epoch)`, `DELETE` and `UPDATE` on exactly the anonymised
columns of `meta.users` — never a table-level `SELECT`, so the eraser cannot read an email or a
credential hash; `SELECT (user_id), DELETE` on `meta.user_phone_verifications`. The pipeline probes
all of them before its first statement and refuses `table_privilege_missing` with nothing destroyed.
A test reads the SQL and the pipeline's column lists and holds them equal.

## Alternatives considered

- **Declare `meta.users` retained.** Says the truth in the proof, keeps the personal data. Rejected:
  a person who belonged only to the deleted company has no remaining purpose for their row, and the
  only reason ever to keep it is a reference from a retained record, which anonymisation answers.
- **Always anonymise, never delete.** One path, no savepoints. Rejected: it keeps an empty row per
  former member for ever, and the `ON DELETE CASCADE` children (read states, push subscriptions,
  identity-provider links) would stay too.
- **Delete with a cascade on every `meta.users` reference.** Would make deletion always succeed.
  Rejected: 98 references are `ON DELETE RESTRICT` on purpose, many of them in retained tables, and
  changing them would let an erasure destroy retained records about the person.
- **Retire the tenant row first.** The plan's suggestion for residual 2. Rejected in favour of the
  lock: the lock gives the same guarantee for referencing tables without moving `fromState`'s read,
  and the post-commit retire in `node.ts` stays as an idempotent second write.
- **Acknowledge on any closed incident, ignoring the finding.** Simpler. Rejected: a person closing
  an incident about one defect has not decided about a different one that appears later.
- **Fingerprint the verdict and reference state too.** Rejected: one episode is reached by three
  paths that carry different verdicts for the same record, so the fingerprint would change with the
  path and the close would not hold.

## Consequences

- **Positive:** a company deletion leaves no former member's contact details or credential; the
  proof says how many people were deleted or anonymised; a proof's coverage is signed; a store switch
  cannot hide rows from the erasure; a person can close a known tamper finding without it paging again.
- **Negative:** the deletion now locks every former member's user row and the tenant row for the
  length of the transaction; a deployment that switched stores cannot delete a company until it deals
  with the old tables; the eraser role holds more privileges than before (column-scoped).
- **Neutral:** the response body of the deletion route is unchanged; the identity counts are on the
  pipeline's outcome and in the proof's scope.
- **Reversibility:** v5 proofs stay readable whatever later versions do. The grants can be revoked
  with the code that needs them. Deleted user rows cannot be restored.

## Implementation notes

- `packages/tenant-lifecycle-pg/src/identity-erasure.ts`: the lock, the retire, the member read, the
  delete-else-anonymise, and the column lists the grants are checked against.
- `deletion-pipeline.ts`: the privilege probe and the tenant lock at the start, member ids read before
  the shared erasure, the identity erasure after the schema erasure, the coverage on assembly, and the
  in-transaction retire after the tombstone is written.
- `packages/tenant-lifecycle/src/tombstones.ts`, `tombstone-proof.ts`, `tombstone-assembly.ts`: v5.
  The `data_subject_erasure` kind and its maps are untouched; the contract change is additive.
- `meta.tenant_tombstones.erasure_coverage` (nullable JSONB, no default) and the widened
  `proof_version` CHECK. Both are planned by `migrate`.
- `incident-response-runtime`'s `IncidentDeclarer.findLatestEnded?`, implemented by the Postgres
  declarer over `status IN ('closed', 'cancelled') ORDER BY declared_at DESC, incident_id DESC`.
- `deploy/README.md` gains an upgrade note.

**Verified.** `tenant-lifecycle` 576 tests, `tenant-lifecycle-pg` 625, `kernel` 1009, `kernel-pg` 948,
`testing` 840, `incident-response-runtime` 198, `incident-response-runtime-pg` 345, `operate-server`
8773; typecheck clean on each. Live on PostgreSQL 16 in compose order (`crossengin apply`, the role
scripts, `document-indexes`; for `pg-columns` also `column-schema` and the role scripts again), the API
as `crossengin_app` with the deletion run as `crossengin_eraser`, on both stores. Each run created
company A and company B and three people in A: one only in A, one also in B, and one named by a
`meta.compliance_attestations` row (a retained table); the first had a phone-verification row. A
deletion request was submitted by one operator and verified by another, and the company deleted over
HTTP. On both stores: the first person's row and phone rows were gone; the second was unchanged, with
only the B membership left; the third was anonymised; company A read `deleted` and B `active`; the
stored proof was `v5`, named `meta.users` and `meta.user_phone_verifications` in its scope, carried 20
retained tables in its coverage (127 examined on `pg`, 188 on `pg-columns`), and verified with no defect
against its attestations. The eraser's column grants were read back from `information_schema`. Two
negative controls: on `pg-columns`, a leftover table with the column store's policy made the deletion
refuse `boot_schema_table_undeclared` with every person and the phone row untouched; on `pg`, with the
column store's 61 tables still in `public`, the deletion refused the same way. The acknowledgement in
residual 5 is covered by unit tests only.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A deleted user's `ON DELETE CASCADE` children in *other* companies (a SAML or OIDC subject link with no membership, read states) are removed and not counted. Should the count include them, or should such a link keep the user? | maintainers | 2027-03-31 |
| An anonymised row is counted in the proof's row figure with zero bytes. Is a separate attestation outcome for "made unidentifiable" worth a v6? | maintainers | 2027-03-31 |
| `meta.access_requests` keeps an applicant's email after their company is deleted; it has no tenant and no link to the user. Should approval link it so the erasure can reach it? | maintainers | 2027-03-31 |
| Residual 2 is open for column-store entity tables, which carry no foreign key to the tenant row. A per-tenant advisory lock taken by every column-store write would close it. | maintainers | 2027-03-31 |
| ADR-0458 said the eraser holds no `UPDATE` anywhere; it now holds column `UPDATE`s on two tables. Is a separate, narrower role for the identity step worth it? | maintainers | 2027-03-31 |
| A finding that clears while its incident is closed, then recurs identically, stays acknowledged: nothing records the clear. | maintainers | 2027-03-31 |

## References

- GDPR Articles 5(1)(c), 12(3) and 17.
- ADR-0335 (actor columns), ADR-0351 (proof version tags), ADR-0458 (eraser role).
