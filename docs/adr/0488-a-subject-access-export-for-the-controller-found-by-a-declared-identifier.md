# ADR-0488: A subject-access export for the controller, found by a declared identifier

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-12 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0417 (the absence made honest), ADR-0379 (no per-subject erasure), ADR-0367 (a bounded read declares how far it looked), ADR-0313 (an unrecordable privileged read is refused), ADR-0464 (a keyed digest in a log that outlives an erasure), ADR-0388 (the reviewer's section census), ADR-0348 (manifest-only rules are validation errors), ADR-0361 (the resolved-field aperture), ADR-0400 (the audit log is fenced and retained), ADR-0359 (an encrypted column cannot be filtered) |

## Context

GDPR Article 15 (access) and Article 20 (portability) had no code path: ADR-0417 made that honest in
the documents and register item P1.4 named it. The tenant is the controller and the platform its
processor, so what is missing is a tool the controller's administrator uses to answer "what do you
hold about me" and "give me my data" — not a route the data subject calls.

Measured before designing:

- **No field says which value identifies a person.** `FieldSchema` carries `classification` and
  nothing that names a key. Of the classified fields across the seven resolved packs, the ones on a
  record that *is* a natural person are `Employee.{work_email, personal_email, national_id}`,
  `Contact.email`, `Lead.email` (core), `Patient.{mrn, email}`, `Citizen.{national_id,
  contact_email}` and `Student.student_email`. Classified emails on `Account`, `Vendor`, `Supplier`,
  `Subcontractor` and `SalesOrder.customer_email` belong to companies or *mention* a person on a record
  about something else.
- **What reaches a person's data is the reference graph.** `erp-core` has 11 reference fields into
  `Employee` (`Timesheet.employee_id`, `LeaveRequest.employee_id`, `Employee.manager_id`,
  `Lead.owner_id`, …); healthcare adds `Encounter.patient_id`, and `Observation` hangs from
  `Encounter`, not from `Patient`. One plain hop misses observations; two plain hops from `Employee`
  reach every employee of a department the subject manages (`Department.manager_id`, then
  `Employee.department_id`). `many_to_many` relations across the seven packs: **0**.
- **Who can read it.** Over all seven resolved packs, `erp_admin` reads every `erp-core` entity and
  every classified field there; it reads **none** of `Patient`, `Encounter`, `Observation`,
  `Citizen` or `Student` in their vertical packs, whose domain roles hold those grants.
- **Where to record it.** `meta.subject_access_requests` has no store, and its storeless declaration
  records five facts against giving it one — the sharpest being that it is in neither retention set
  and carries no `DELETE` fence, so the record of an answered request would last exactly as long as
  the tenant chose. `meta.audit_log` is retained by the Article 17 erasure and fenced (ADR-0400).
- **`@crossengin/data-lineage` does not fit.** It models a provenance graph of data *nodes* and a
  request lifecycle with an Article 12(3) clock; the export reads entity *records*. Wiring it would
  add a dependency to carry a vocabulary nothing here produces, so it stays unimported (and the
  ADR-0417 fence that asserts so stays green).

## Decision

**1. A field-level `dataSubject: true` marker.** It means *this field's value identifies the natural
person the record is about*. It is validated (ADR-0348's split — a property of the manifest alone):
the field must be one of `text`, `email`, `phone`, `uuid`, `integer`, and classified `pii`, `phi` or
`regulated`, because a value that identifies a person is personal data by definition and the
classification is what puts the identifier behind a sensitive-field grant. Checked over
`resolvedFields`, with a trait-specific message (ADR-0361). It is merged across lineage and hashed
because it is a field property; `fieldDataSubjectChanges` in `change-detail.ts` feeds the reviewer's
diff a `data_subject_changed` field change and warning — **additive** when added (it widens what an
export finds), **breaking** when removed (a request keyed on it is then refused). Ten fields are
marked across the packs, the list above.

**The same annotation is designed for per-subject erasure.** `dataSubjectIdentifiers` and
`dataSubjectEdges` live in the kernel so an export and a future erasure (ADR-0379's missing
capability) find the same records: the marker finds the subject's own records, `owned` edges are what
an erasure would delete with them, and `references` are what it would have to scrub or retain.

**2. Edges, owned and referencing.** A reference field is `owned` when a relation declares it
`onDelete: cascade` — in either relation shape — and followed **transitively**; any other reference is
`references`, exported and **never expanded**. Array references and `many_to_many` links are not
followed, and the export says so.

**3. `POST /v1/meta/subject-access/export` `{entity, field, value}`**, registered by
`compileOperateServer` under `--subject-access-role` (repeatable, opt-in), so a tenant serving its
own activated manifest is answered from that manifest. POST so the identifier stays out of URLs.

- An email matches case-insensitively (a `contains` pre-filter the in-memory comparison narrows); every
  other kind exactly. A value holding a backslash, which `ILIKE` reads as an escape, reads the entity
  instead of pre-filtering.
- Where the store declines a filter (`ListSurfaceUnserveable` — an encrypted column on
  `--store pg-columns`), the entity is read whole and compared, against the same budget: slower,
  never narrower.
- **Bounded and declared** (ADR-0367's `report` position): `--subject-access-ceiling` (100..100000,
  default 10000) bounds rows read across the export; past it `complete: false`, the stopped sections
  say so, and `unreached` names every edge not read.
- **It never withholds.** The export is an act on the administrator's grants: every section holding
  records must be readable entity-wide (`rbacCheckForRecords`, each record's obligations discharged)
  and field by field (`computeClassifiedFieldRedactionForRecords` with the deployment's sensitive
  policy). Otherwise 403 `subject_access_grant_insufficient` naming each entity and field. Silently
  redacting would be an Article 15 answer that reads as complete and is not (ADR-0337). The check runs
  over sections that hold records, so an entity the export never touched cannot refuse it; the stated
  cost is that a refusal tells the holder of this deliberate grant that such records exist.
- A credential naming no person is refused (`principal_names_no_person`), because a disclosure must be
  attributable.
- Self-describing: format tag, manifest name/slug/version/hash, tenant, the subject, `rowsRead`,
  `recordCount`, sections with relation, `via` and `containsOtherDataSubjects` (a section whose entity
  is itself a person record — Article 15(4): the controller reviews it), the manifest's *other*
  identifiers (the export searches one field and does not guess that two values name one person), and
  what it did not follow.

**4. The record.** Each export is written to `meta.audit_log` (operation `subject_access.exported`)
**before** it is served; an unrecordable export is 503 and serves nothing (ADR-0313). The identifier is
an HMAC under `deriveSubjectAccessIdentifierKey(pepper, tenantId)` — a seventh HKDF label from the
credential pepper, salted per tenant so one address exported by two controllers leaves unlinkable
digests — with the pepper version beside it, and never the value (ADR-0464's reason: the log outlives
the person's erasure). Hence `--subject-access-role` requires `--credential-login` and a Postgres store,
refused at parse by name.

## Alternatives considered

- **An entity-level declaration of the subject key.** It would say "this entity is a person record"
  directly, but still needs the field, and a field marker gives that statement for free (an entity with
  a marked field is one) while riding the field's existing merge, hash and diff machinery.
- **Two plain hops, or one.** Measured above: two reach other people's records wholesale, one misses
  `Observation`. The owned closure is the line the manifest itself draws with `cascade`.
- **Redact what the administrator cannot read.** Refused: an export missing fields or records looks
  complete. A refusal names the grant to add, which is a role on the membership.
- **Give `meta.subject_access_requests` a store.** Refused for this increment: the request lifecycle
  (receipt, the one-month clock, an extension) is a separate surface, and that table as catalogued is
  deletable by the tenant and erased with it. The export is the fulfilment and is recorded where the
  record survives.
- **GET with the identifier in the query string.** Refused: proxies and access logs keep URLs.

## What was verified live

PG 16.15, catalog applied by `crossengin apply`, the API as the non-owner `crossengin_app` role
(`superuser=f bypassrls=f`, owns 0 tables), `--pack erp-healthcare`, on `--store pg` (with
`--allow-plaintext-phi`) and on `--store pg-columns` (with a column secret, `Patient.mrn` stored as
`bytea` beginning `c30d04`). Same probe on both stores, identical outcomes unless noted:

- Two subjects in one tenant: exporting Alice by `work_email` (sent as `alice@ACME.test` against a
  stored `Alice@Acme.test`) returned her `Employee`, her `LeaveRequest` (owned), and as references Bob
  (whose `manager_id` is Alice, flagged `containsOtherDataSubjects`) and a `Lead` she owns; Carol's id,
  email and leave request were **absent**. Exporting Carol returned only Carol's records.
- Cross-tenant: tenant B holds an `Employee` with the same address; tenant B's administrator got only
  that record, and tenant A's export never named it.
- Owned closure and the encrypted path: `Patient.mrn` = `MRN-0001` returned the patient, the encounter
  and its observation (`value_text` `120/80` decrypted), and not the other patient's. On `pg-columns`
  `rowsRead` was 4 for 3 records — the scan fallback read both patients — against 3 on `pg`.
- Ceiling: an employee with 105 leave requests at ceiling 100 answered `complete: false`, `rowsRead`
  100, the leave-request section `complete: false`, and ten edges named in `unreached`.
- Refusals: `erp_viewer` (no grant) 403 `subject_access_role_required`; `hr_manager` (granted, but
  cannot read `Lead`) 403 `subject_access_grant_insufficient` naming `Lead` — and served for Carol, who
  owns no lead; `Employee.given_name` 422 `field_not_a_subject_identifier` listing the seven
  identifiers; a service-account api-key on tenant A 403 `principal_names_no_person`.
- Record: six exports left six `subject_access.exported` rows with a 64-hex digest and counts; a regex
  over `after` for every subject value matched **0** rows; refused exports left none. With `INSERT` on
  `meta.audit_log` revoked from the app role (token minted first), the export answered 503
  `subject_access_unrecordable` and the row count did not move; with it restored, 200 and +1.
- `GET /v1/meta/openapi` describes the operation with a request body and 200/400/401/403/422/503, and
  it is not in the `undeclared_success_response` gap.

## Open questions

1. **No request handle and no clock.** Article 12(3)'s one-month deadline is the controller's to track;
   the export records fulfilment only. A store for `meta.subject_access_requests` needs its fact (4)
   answered first (retention and a `DELETE` fence).
2. **The tenant-status gate classifies the route as a write** (POST), so a `suspended`, `archived` or
   `pending_deletion` tenant cannot run an export while it still owes Article 15 answers.
3. **An `Idempotency-Key` on the request stores the response** (ADR-0449), i.e. a copy of the export in
   the idempotency store. Nothing refuses the header on this route.
4. **One identifier per export.** The same person held under another identifier (an employee who is also
   a contact) needs a second export; `otherIdentifiers` lists them. Matching is exact or case-folded,
   never fuzzy.
5. **Not marked, conservatively:** phone numbers, `employee_number`, `student_number` (unclassified, and
   the rule requires a classification), `SalesOrder.customer_email` (a retail customer has no person
   record, so a B2C customer's orders are reached by no export today).
6. **`--credential-login` is required** for the digest key, so a `--jwks-*` deployment with person
   principals cannot mount the export.
7. **No rate limit** on an expensive read beyond the ceiling.
8. **Past values in `meta.audit_log`** (ADR-0428's before/after) are personal data the export does not
   read.

## Merge notes

New flags `--subject-access-role` and `--subject-access-ceiling`; nothing in `deploy/` passes them, and
the fence in `deployment-defaults.test.ts` asserts that while `ORACLE.md` says the export is opt-in.
`ROLE_OPTION_IS_PLATFORM_AUTHORITY.subjectAccessRoles` is `false`: the export never discloses beyond the
holder's own read grants. No META table added.
