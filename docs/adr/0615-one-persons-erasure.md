# ADR-0615: One person's erasure inside a company

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | Self-review (no reviewer agent was available in this session) |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0316, ADR-0328, ADR-0379, ADR-0428, ADR-0488, ADR-0511, ADR-0595 |

## Context

GDPR Article 17 lets a person ask a company to erase what it holds about them. Until now the platform
could only erase a whole company (ADR-0316 to ADR-0330). ADR-0379 stopped that pipeline from claiming a
per-person erasure (`data_subject_erasure`) because it destroyed everyone's data, and left the
per-person erasure unbuilt. ADR-0595 then gave access and portability requests a tracked handle with
a legal deadline, four-eyes verification and an hourly sweep, and named per-person erasure as its first
open question.

So a company that received an erasure request had no way to answer it inside the platform. It could
find the person's records with the access export (ADR-0488), but deleting them was a set of hand-made
deletes and updates with no plan, no record of what was done, and no proof.

Three facts shaped the design:

- **The records are found the same way as an export.** The access export walks from each record a
  `dataSubject` identifier matches, through records owned over cascade relations, then one hop of
  records that reference them. An erasure that found records differently could disagree with the
  export about what the company holds.
- **Not every record can be deleted.** An employee's record is referenced by expense claims and
  timesheets that must be kept for years; a medical record is kept by law. Only the company's design
  knows which entity is which, so the design has to say.
- **The audit log keeps values.** `meta.audit_log` is hash-chained and retained after an erasure. It
  withholds sensitive-classified fields, but an unclassified identifying field (an employee's name,
  for example) was stored in full in every write's before and after.

## Decision

A subject access request may have the right `erasure` (legal basis `gdpr_article_17`). It uses the
same handle as an access request: submitted, verified by a second person, a deadline of one calendar
month extendable once, rejected with a reason, and the same hourly deadline sweep. It is answered by two
new routes, not by `fulfil`:

- `POST /v1/meta/subject-access/requests/{id}/erasure-plan` `{value, alsoIdentifiedBy?}` returns the
  plan and writes nothing.
- `POST /v1/meta/subject-access/requests/{id}/erase` `{value, alsoIdentifiedBy?, planSha256}` runs
  exactly that plan.

Both are open only to the person who verified the request, so the submitter and the executor are two
people. The value must digest to the identifier the request was submitted with. `alsoIdentifiedBy`
names other identifier fields the same value is searched in (the person's email is also a candidate's
and an employee's); it is the executor's assertion and is listed in the plan and the proof.

**Each entity declares what erasure does to it.** `Entity.erasure` is `{action, reason, obligation?,
anonymiseFields?}` with action `delete`, `anonymise` or `retain`. Validation refuses a `retain` without
an obligation, an obligation or field list on `delete`, an anonymised field that does not exist or
cannot be given a neutral value, an `anonymise` that leaves one of the entity's own identifiers in
place, and an entity that is not `delete` while its owning parent is (the parent's cascade would delete
it anyway). Obligations come from `RETENTION_OBLIGATIONS`, which gains
`pharmacovigilance_records`. Every built-in pack declares one on each entity a person's records can
live in, with a one-line reason, and a test holds all eight packs to that.

**The plan is the walk, decided by the declarations.** Records the person owns (matched or reached by
cascade) are deleted, anonymised or kept. Records that only reference them are left alone and listed;
where the relation is `set_null` the plan says the link will be cleared. The plan refuses, naming what
is wrong, when:

- an entity among the person's records declares nothing (`subject_erasure_undeclared`);
- the read ceiling cut a section (`subject_erasure_incomplete`);
- the executor cannot read a field the walk returns, or may not delete or update an entity it would
  change (`subject_erasure_grant_insufficient`);
- a record that must be deleted is referenced through a `restrict` relation
  (`subject_erasure_delete_restricted`).

An anonymised field gets a deterministic replacement: an optional field is cleared, a required text
field becomes `erased-<12 hex>`, a required email becomes `erased-<12 hex>@erased.invalid`. The token
is a hash of the tenant, entity, record and field, so it holds nothing of the person and stays unique
for a unique column.

**The erase runs as the verifier, through the gateway's own handlers, in one transaction.** It plans
again inside the unit of work (ADR-0511) and stops if the plan's digest changed. Then it dispatches
each update and delete as the verifying person, anonymising first and deleting the deepest records
first, so the write mask, document locks, guards and audit trail all apply. There is no bypass of the
write mask: a field the law requires erasing that the executor may not write is a role the company
grants, and a grant that let a subject-access role write any field would be much wider than erasing one
person. Any refusal part-way rolls everything back (`subject_erasure_write_refused`, carrying the
handler's own answer).

**The proof.** Inside the same transaction the deployment writes a v1 `data_subject_erasure` tombstone
and moves the request to `complete`. The tombstone's id and `retainedDataReference` commit to the
digest of the erasure's manifest, which lists every record by entity and id with its outcome (fields
for anonymised, obligation for kept) and the records left alone, and no value of the person. The
subject is named by the keyed digest (`hmac-sha256:v<version>:<digest>`). The tombstone is anchored in
the tenant's audit chain, executed by the verifier and approved by the submitter. The request's
`bundleSha256` holds the manifest digest. The act is recorded in `meta.audit_log` before anything is
written, with the manifest's record list, and a rollback leaves an `act_not_applied` row.
`data_subject_erasure` stays refused by the tenant-wide pipeline (ADR-0379), so this path is the only
one that writes it.

**The audit log going forward.** A write's audit row now withholds an entity's `dataSubject` fields and
its declared `anonymiseFields` as `personal`, beside the sensitive classes it already withheld. The
erasure's own writes withhold every field except the id and reference fields. Older audit rows are not
rewritten: the log is hash-chained and signed, and rewriting it would break the proof that it has not
been edited.

**The tombstone sweep knows where this proof points.** A per-person tombstone names a subject access
request (`sar_…`), not a deletion request. The deletion reconciler's tombstone sweep would have called
every such proof `dangling` and escalated it. It now asks the subject access request store for a `sar_`
reference (`subjectAccessRequestExists`, wired at both reconciler sites).

**Turned on by `--subject-erasure`**, which needs `--subject-access-role`, a Postgres store, and an audit
chain key to anchor the proof. Without the chain key the boot line says the right is not served, and an
erasure request is refused `subject_erasure_not_served`. The console's Subject access page offers
"Erasure (Article 17)" as a right and, on a verified erasure request, a plan-then-erase panel showing
every record and the proof, in English and Arabic.

## Alternatives considered

- **Bypass the write mask for the erasure's anonymise updates, narrowly and audited.**
  - **Pros:** a company's data-protection officer would not need write grants on every field.
  - **Cons:** it turns a subject-access role into a role that can write any field in the company;
    "narrow" would mean a new set of rules about which fields and when.
  - **Why not:** refusing with the missing grant named is honest and the company can grant it.

- **A new catalog table for the erasure manifest, or a new tombstone content version.**
  - **Pros:** the manifest would be stored structurally beside the proof.
  - **Cons:** a migration, a CHECK change on every deployment, and a fifth content tag.
  - **Why not:** the v1 tombstone already commits to an id and a reference; making both commit to the
    manifest digest binds the proof to the manifest, and the manifest itself is in the audit row
    recorded before the erasure.

- **Follow every record that references the person and erase it too.**
  - **Pros:** catches a person's name typed into an unrelated record.
  - **Cons:** those records are about something else (an invoice, an expense claim); deleting them is
    wrong and anonymising them needs a declaration on entities that do not hold personal data.
  - **Why not:** referencing records are listed in the plan and the proof so a person can see them,
    and are left alone.

- **Store the extra identifiers (`alsoIdentifiedBy`) on the request at submission.**
  - **Why not:** it would need a column and a second four-eyes decision; the executor is already the
    second person and the identifiers are named in the plan and the proof.

## Consequences

- **Positive:** an Article 17 request can be answered inside the platform, with a reviewed plan, one
  transaction and a proof anchored in the chain. Every built-in pack says what erasure does to each
  entity, and a design that does not say is refused by name rather than guessed.
- **Positive:** audit rows written from now on no longer keep a person's identifying fields.
- **Negative:** older audit rows keep unclassified values written before this change. The erasure
  cannot remove them.
- **Negative:** the executor needs read access to every field of the person's records and write access
  to every entity the erasure changes.

## What was verified

- Unit tests: kernel validation of declarations (12), the per-person proof (tenant-lifecycle), the
  plan and erase through a compiled server over the in-memory store (12: plan contents, erase as the
  verifier, a wrong plan digest, rollback when the proof cannot be written, submitter refused, wrong
  value, undeclared entity, restrict reference, not served, fulfil refused), the deployment wiring (3),
  the eight built-in packs' declarations, and the tombstone sweep's `sar_` references (3). Full suites:
  operate-runtime 2482, operate-server 8776 (one design-runner timing test failed under load and passes
  alone), operate-web 5260, kernel 1021, kernel-pg 948, testing 840, tenant-lifecycle 524,
  tenant-lifecycle-pg 612, data-lineage 161; typechecks clean.
- Live on Postgres 16, in compose order (catalog applied, `app-role`, `column-schema` for pg-columns,
  `document-indexes`), the API as `crossengin_app` with the compose command plus
  `--subject-access-role erp_admin --subject-erasure` (the AI design flags were dropped because no model
  was configured). On **both** `--store pg` and `--store pg-columns`:
  - one person with a contact, a candidate with an application and an interview, and an employee with
    a leave request and an expense claim; a second contact for someone else; an activity naming the
    contact;
  - the submitter verifying was refused; the second person verified; the submitter planning was
    refused (`subject_erasure_executor_not_verifier`); the verifier's plan listed 4 deletions
    (contact, candidate, application, interview), 2 anonymisations (employee, leave request) and 2
    records left alone (the expense, and the activity whose link is cleared);
  - with a trigger raising on the contact's delete, the erase answered 409
    `subject_erasure_write_refused`, and the employee, candidate and interview were unchanged and the
    request still verified;
  - a wrong plan digest answered 409 `subject_erasure_plan_changed`;
  - the erase then answered 200: the four records gone, the other contact and the expense present, the
    employee's name and emails replaced with markers and its national id cleared, the activity's link
    cleared, the request `complete` with the manifest digest, one `data_subject_erasure` tombstone
    anchored in the chain, and `verify-chain` OK for the tenant;
  - no audit row held the person's email or name, including the erasure's own write rows.
  - On `--store pg` with a manifest whose `Contact` declared nothing, the plan answered 422
    `subject_erasure_undeclared` naming `Contact`.
- Invoices were not part of the live check: in `erp-core` an invoice names an account, not a person,
  so no identifier reaches it.

## Open questions

1. Records that reference the person are left alone, so a person's name typed into an activity's
   subject or a note's text survives. Finding free text needs a search the platform does not have.
2. Older audit rows keep values written before this change. A company that needs them gone has no
   tool; rewriting the log would break its chain.
3. `many_to_many` relations are not followed by the walk, as in the export.
4. A tenant's own activated design (and the AI designer, which is not taught `erasure`) may declare
   nothing, so its erasures refuse by name until someone adds the declarations.
5. The extra identifiers are the executor's assertion and are not stored on the request.
6. The executor's grants decide what can be erased; there is no separate erasure grant.
7. The proof is a v1 tombstone. Its scope lists entity names, not tables, and the manifest is in the
   audit row rather than in a structured column.
8. A record kept under an obligation stays as it is; nothing schedules its deletion when the
   obligation ends.
