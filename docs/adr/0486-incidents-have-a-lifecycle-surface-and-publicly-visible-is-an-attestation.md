# ADR-0486: Incidents have a lifecycle surface, and `publiclyVisible` is an attestation of external communication

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-12 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0289 (incidents as a store), ADR-0293 / ADR-0294 (the declarer seam), ADR-0296 (postmortem, runbook and comms stores), ADR-0313 (record before write), ADR-0326 (close-outs), ADR-0331 (platform-scope audit rows), ADR-0336 (no incident surface), ADR-0363 (a populated table's CHECK is reported), ADR-0372 (tests that pin a defect), ADR-0416 (the `[incident]` boot line), ADR-0474 (a named 500), ADR-0477 (a write must name a person) |

## Context

Register P1.7: no route in the deployed binary could move an incident. The only writers of
`meta.incidents` were automated — `PostgresIncidentDeclarer` (declare, adopt, cancel while untriaged)
and two timeline-note appenders — so the reachable lifecycle, derived by running those writers to a
fixpoint over `INCIDENT_TRANSITIONS`, was **1 of 12 edges** (`declared → cancelled`). Two consequences
followed. A human could not contest an automated declaration (the `human_owned` close-out of ADR-0326
was unreachable). And a **sev1 or sev2 incident could never be closed**, because the contract demands
three things nothing could supply: the on-call roles for `triaged` (`DeclareIncidentInput` has no
role field), `publiclyVisible: true` past `declared` (a status page this platform does not run), and an
attached postmortem at `closed` (`PostgresPostmortemStore` was constructed by nothing — ADR-0336 had it
declared callerless).

`publiclyVisible` was the awkward one. It was a bare boolean anybody constructing an
`IncidentRecord` could set, with **zero readers** workspace-wide, guarding a contract rule whose whole
meaning is *customers were told*. A boolean cannot say who said so or where an auditor would look.

The shipped compose declares no incident automatically (ADR-0416), so before this increment nothing
on a shipped stack created an incident at all.

## Decision

**Routes, not a status page.** A new opt-in grant `--incident-role <role>` (repeatable) mounts thirteen
platform routes under `/v1/platform/incidents`:

| Route | Operation |
|---|---|
| `GET /v1/platform/incidents` | list, keyset-paged newest first, `?status=`, `?severity=`; a row the contract refuses is returned in `unreadable` beside the page, never dropped |
| `POST /v1/platform/incidents` | declare by hand (the declarer is the credential) |
| `GET …/{id}` | the record with its timeline, its postmortems, `allowedTransitions`, and per target the contract's own blockers (`transitionBlockers`) |
| `POST …/{id}/roles` | assign a role; handing off a held one requires a reason |
| `POST …/{id}/severity` | change severity with a reason |
| `POST …/{id}/transition` | move along `INCIDENT_TRANSITIONS`; the executor decides |
| `POST …/{id}/notes` | timeline note |
| `POST …/{id}/external-communication` | attest that customers were told |
| `POST …/{id}/postmortem` | attach a postmortem |
| `POST …/{id}/postmortems`, `PUT …/postmortems/{pmId}`, `POST …/review`, `POST …/transition` | draft, edit (drafting only), review, move a postmortem |

Rules that carry it:

1. **Every write names a person** (`principalUserId`): a credential naming nobody — the bare
   three-field api-key spec — is 403 `principal_names_no_person`, ADR-0477's shape. Reads need only the
   grant.
2. **Every write carries the revision the operator read.** `PersistentIncidentEngine` gained
   `prepare(id, expectedRevision, mutate)` / `commit(prepared)`, and every engine wrapper takes the
   expected revision: a stale one is **409 `revision_conflict`** before anything is mutated or
   recorded, and the store's own `revision` guard still answers a race between prepare and commit.
3. **Record, then write** (ADR-0313): prepare (contract check, no write) → record the act in
   `meta.audit_log` at **platform scope** (`tenantId: null`, ADR-0331 — an incident may name many tenants
   or none) → commit. An unrecordable act is **503 `audit_unavailable`** and nothing is written. A
   refusal *before* the record (illegal edge, blocker, stale revision) writes no row because nothing was
   attempted; one *after* it (the store's race) gets a `platform.incident_refused` row.
4. **Refusals are named**: `incident_not_found` 404, `revision_conflict` 409, `illegal_transition` 409
   with the legal targets, `transition_blocked` 422 with the contract's blockers,
   `postmortem_unpublished` 422, `already_attested` 409, `author_cannot_review` 403, `contract_refused`
   422 with issue paths, and `incident_unreadable` **500** naming the field paths (never a value) for a
   stored row the contract refuses — renamed from the `ZodError` out of `prepare`
   (`IncidentRowUnreadableError`), because otherwise it read as *the contract refuses your change* about
   a row edited before the caller touched it.
5. **A sev1/sev2 closes on a published postmortem**, not merely an attached one: the transition route
   loads the attached postmortem and refuses `closed` unless it is `published` or `amended` and belongs
   to this incident. A postmortem's author cannot review it; publishing needs two reviewers (the
   contract); its severity is copied from the incident so the sev1 action-item rule cannot be dodged.
   There is no race between the gate and the commit: `POSTMORTEM_TRANSITIONS` has no edge out of the
   done pair (`published ⇄ amended`), and the attached id is part of the revision-guarded record.

**`publiclyVisible` becomes an attestation.** `IncidentRecord.externalCommunication` is
`{reference, attestedBy, attestedAt} | null` (`.default(null)`), and the contract holds
`publiclyVisible === (externalCommunication !== null)` **both ways** — so the old rule "sev1/sev2 need
`publiclyVisible` past `declared`" now means "need an attestation". The reference is 1–500 characters
with no surrounding whitespace (a URL or a ticket an auditor follows); `attestedAt ≥ declaredAt`. The
executor no longer accepts a raw `publiclyVisible` on declare, severity change or transition: the only
way to set it is `attestExternalCommunication`, which refuses a second attestation (a later update to
customers is a `comms_sent` note, and the first attestation is kept because it says who made the claim)
and writes a `comms_sent` timeline entry. On the route the attester is **the credential** — the body has
no field for it.

**Catalog.** `meta.incidents` gains three nullable columns with no default
(`external_comms_reference` 1..500, `external_comms_attested_by` ≥ 1, `external_comms_attested_at`
instant-range) and one table CHECK `incidents_external_comms_attestation_check`: all-or-none, the
boolean equals the reference's presence, and `attested_at ≥ declared_at`. META delta: **0 tables,
+3 columns, +1 table constraint.** Incidents stay platform-wide — no `tenant_id`.

**Survey.** `INCIDENT_WRITERS` gains `operator_routes`; the `[incident]` line counts the routes as a
writer when the transition route is registered, so on this increment's live server it reads **12 of 12
lifecycle edges** where it read 1 of 12.

**Console.** `/platform/incidents` (list, filters, load-more, declare) and `/platform/incidents/[id]`
(status with each target's blockers, roles, attestation, severity, postmortems with review/move/attach,
notes, timeline) in `apps/operate-web`, linked from the platform sidebar. Every vocabulary it holds is
compared against the server's declaration as text in `lib/incidents.test.ts`, including the postmortem
transition map (mutation-checked: dropping `amended → published` fails the fence).

**Deployment.** The compose passes `--incident-role platform_admin`. The argument, on the per-flag
clauses register P0.3 now uses: it serves what it mounts (verified live below); what it records is a
claim with an author (every act names its person and is recorded before it lands); its own failure
reaches somebody (a 503 and a named 500, not a silent zero); its concurrency is fenced by the revision;
its cost is bounded by operator activity; and **it changes the answer for no deployment that works
today**, since no incident route existed before and the routes touch only `meta.incidents` and
`meta.incident_postmortems`. `deployment-defaults.test.ts` fences the flag, its role, and that the role
is one the command already grants as platform authority. `incidentRoles` is in
`ROLE_OPTION_IS_PLATFORM_AUTHORITY`, so a credential reset cannot be aimed at an incident operator by
someone who is not one (H-04).

## Alternatives considered

- **Keep `publiclyVisible` a boolean the route sets.** Refused: it records no author and no evidence,
  so the one contract rule about telling customers would be satisfiable by a click. Removing the raw
  input is what made the attestation the only route; a test asserts `DeclareIncidentInput` has no
  `publiclyVisible` key (`@ts-expect-error`).
- **Relax `requiresStatusPage` so sev1/sev2 can leave `declared` without it.** Refused: it removes the
  rule rather than giving it a producer.
- **Attach-only close gate (the contract's `postmortemId !== null`).** Refused: an attached draft would
  close a sev1; the route requires the attached postmortem be published.
- **A `tenant_id` on `meta.incidents`.** Out of scope by the owner's decision; incidents stay platform
  records.
- **Let a populated deployment's migration plan the new CHECK.** Not available and not wanted
  (ADR-0363): on a populated table Postgres cannot prove the new constraint is implied, so it is reported
  as `constraint_widening_unproven` with the `BEGIN`/`ALTER`/`COMMIT` triple. Measured below. On an empty
  table (every fresh deployment) it is planned.

## Verified live

PG 16 on a throwaway cluster, catalog applied by `crossengin apply --confirm` (994 statements, 0
failed), the shipped `app-role.sql` creating `crossengin_app` (`superuser=f bypassrls=f`, owning 0
tables), and the real server run as that role with `--store pg --pack erp-core --incident-role
platform_admin`. Credentials were api-key specs naming three people (`platform_admin`), one
`erp_viewer` naming a person, and one bare three-field spec.

| Arm | Result |
|---|---|
| list as `erp_viewer` (no grant) | **403** `forbidden` |
| declare with the bare key | **403** `principal_names_no_person` |
| sev3 `declared → triaged` with no roles | **422** `transition_blocked`, blockers name `incident_commander, scribe, comms_lead` |
| assign role with the revision before the last write | **409** `revision_conflict` |
| sev3 assign ×3 → `triaged` → `mitigating` → note → `resolved` → `closed` without root cause | **422**, blocker `rootCause: closed incidents must declare rootCause` |
| same with `rootCause` | **200**, `closed`; `allowedTransitions: []`; `closed → resolved` **409** `illegal_transition` |
| sev1 with all five roles, `→ triaged` without attestation | **422**, blocker `publiclyVisible: … an attestation …` |
| attest with a blank reference | **400** |
| attest | **200**; a second attestation **409** `already_attested` |
| sev1 `→ triaged → mitigating → resolved`, then `→ closed` with no postmortem | **422** `postmortemId: severity 'sev1' requires a postmortemId` |
| draft a sev1 postmortem with no action item | **422** `sev1 postmortems must declare at least one action item` |
| draft with one, attach while `drafting`, `→ closed` | **422** `postmortem_unpublished … is 'drafting'` |
| author reviews own postmortem | **403** `author_cannot_review` |
| publish with one reviewer | **422** `published postmortems require at least 2 reviewers` |
| second reviewer, publish, `→ closed` | **200**, sev1 `closed` |
| a note with `INSERT` on `meta.audit_log` revoked from the app role | **503** `audit_unavailable`; revision 1 → 1, timeline 1 → 1. Grant restored: **200**, revision 1 → 2 |
| list filters | `?status=closed` lists the closed sev1; `?status=bogus` and `?cursor=garbage` **400**; `?limit=1` pages with a readable cursor |
| `meta.audit_log` | 42 rows across 9 operations, **every one `tenant_id IS NULL`**; 0 `platform.incident_refused` rows (no commit lost a race) |
| owner `UPDATE … SET publicly_visible = true` with no reference | **23514** `incidents_external_comms_attestation_check`; clearing the reference on an attested row: **23514**; a no-op update: `UPDATE 1` (control) |
| `GET /v1/meta/openapi` | all **13** operations described |
| a stored sev1 edited to `publicly_visible = false` past `declared` | list: in `unreadable` with `publiclyVisible: custom`; `GET` and a write: **500** `incident_unreadable` naming the path (before the rename: an unclassified 500) |
| control: same server without `--incident-role` | `GET /v1/platform/incidents` **404**; `[incident]` says nothing in the process declares an incident |
| control: `--store memory --incident-role platform_admin` | refused at parse naming both tables |
| `[incident]` boot line with the flag | writers are the incident routes; **12 of 12** lifecycle edges |

Upgrade path, measured on the same cluster after dropping the three columns and the constraint from a
table holding 5 rows (all `publicly_visible = false`, which is every row a pre-upgrade binary could
write — no non-test producer ever set it `true`): `apply --plan` → 3 `add_column` steps planned and the
CHECK reported; after `apply --confirm`, the re-plan reports `constraint_widening_unproven` with the
triple; running it → `(nothing to do — the live schema matches the catalog)`.

**Not verified live:** the console pages against a running server (they were checked by `tsc`,
`next build` and unit tests of `lib/incidents.ts`), and the store's own revision race (covered by a unit
test with a racing connection).

## Consequences

- **Positive:** every lifecycle edge is reachable by a person, a sev1/sev2 incident can be closed, and
  the status-page rule has an author and a reference behind it.
- **Negative:** a hand-declared incident pages nobody — the routes have no escalation policy. An
  existing deployment owes one manual `ALTER` for the attestation CHECK (reported by `apply --plan`).
- **Reversibility:** the flag is opt-in in the binary; removing it from the compose unmounts the routes.
  The contract change is not trivially reversible: a stored attestation would have to be kept.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A hand-declared sev1/sev2 pages nobody; should the declare route reach the page dispatcher the escalators use? | platform | next increment touching paging |
| `RunbookSpec` has no steps and `meta.incident_communications` has no route; the comms timeline is a note, not a record of what customers were sent | platform | — |
| The console list shows no SLA standing (`assessIncidentSla` exists and is not called by the routes) | platform | — |
| An automated declaration and a human transition can race; the declarer's `cancelIfUntriaged` uses the store's revision guard, which is correct, but its refusal is reported nowhere a human reads | platform | — |
| The table CHECK is standing manual SQL on every existing deployment until run | operators | each upgrade |
