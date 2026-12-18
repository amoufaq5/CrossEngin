# ADR-0550: A UAE debit note is refused when it is written, and an ETA cancellation can be asked again

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0530 (ZATCA), ADR-0531 (UAE PINT AE), ADR-0539 (CSID renewal, debit notes), ADR-0545 (Egypt ETA) |

## Context

Three e-invoicing follow-ups were open after ADR-0539 and ADR-0545.

1. **UAE debit notes.** ADR-0539 refused a UAE debit note (`einvoice_debit_note_unsupported`) on the
   ground that PINT AE "states invoices and credit notes only", and left as its open question 5 whether
   PINT AE has a debit-note type. Nobody had checked the specification itself.
2. **ZATCA CSID renewal** (`operate-server einvoice renew-zatca`) had been run live once, inside
   ADR-0539's own increment, but the merge of the ERP gap batch recorded it as not verified.
3. **ETA cancellation** (`POST /v1/einvoicing/invoices/{id}/cancel`) was likewise recorded as not
   verified after the merge. Nothing had tested what a repeated cancel does, or what happens when ETA
   cancels the document and its answer is lost.

## What was measured

### PINT AE has no debit note

The specification was read from the official release, not from memory. Source: the resources
archive of PINT AE Billing 1.0.4, `https://docs.peppol.eu/poac/ae/pint-ae/resources.zip`, downloaded
2026-12-18. It is the release ADR-0531 validated against.

- `trn-invoice/codelist/UNCL1001-inv.gc` lists exactly two invoice type codes: **380** (commercial
  invoice) and **480** (invoice out of scope of tax).
- `trn-creditnote/codelist/UNCL1001-cn.gc` lists exactly two credit-note type codes: **381** (credit
  note) and **81** (credit note related to goods or services).
- Rule `ibr-cl-01` (`PINT-UBL-validation-preprocessed.sch`, line 345) enforces those lists:
  `contains(' 380 480 ', …)` for an invoice and `contains(' 81 381 ', …)` for a credit note.
- `bis.pdf` (the BIS document in the archive) mentions "debit" only for bookkeeping and for debit-card
  payment means. No debit-note document is defined.

ZATCA's type 383 is therefore not a PINT AE document. To confirm against the official validator, a
UAE invoice this deployment issued was changed to carry 383 and run through the official XSLT with
Saxon-HE 12.5. It produced exactly one fatal failed assertion, `[ibr-cl-01]-The document type code
(ibt-003) MUST be coded by the invoice and credit note related code lists of UNTDID 1001.`

A PINT AE **invoice** (380) may carry a preceding-invoice reference (IBG-03, `cac:BillingReference`).
The release's "Standard invoice - Extensive" example does. It may also carry a document note
(IBT-022, `cbc:Note`).

### What a UAE debit note did before this change

The refusal fired only at **issue**, in the mapping. On a tenant with an active UAE unit, an
`Invoice` with `document_type: "debit_note"` could therefore be created as a draft. Its `send` was
refused `einvoice_issue_required`, and its issue was refused `einvoice_debit_note_unsupported`. It was
a draft that could never leave draft, written with a number from the invoice sequence.

The mapping also never carried an invoice's `notes` onto a UAE invoice. Only a credit note's reason
became `cbc:Note`. So the remedy the refusal named ("issue the further charge as an invoice") had no
way to say which invoice the charge belonged to.

### What ETA cancellation did, live, before the fix

This was measured against the local fake ETA (setup under *Verified live*), before any change to the
cancel path:

- **Cancel of a valid invoice:** 200, `voided: true`. The document is `cancelled` here and at ETA,
  and the invoice is `void`. This part worked.
- **The same cancel again:** 409 `einvoice_state_unsupported`, with *"only an Egyptian e-document is
  cancelled; a Saudi or UAE invoice is corrected with a credit note"*. This is safe (nothing is
  voided twice), but the sentence is false about an Egyptian invoice whose cancellation has already
  happened.
- **A cancel ETA refuses** (window closed, `OperationPeriodOver`): 409 `einvoice_cancel_refused`.
  The invoice stays `sent`, and the document stays `valid` here and at ETA. A repeat is refused the
  same way. This was correct.
- **A cancel whose answer is lost** (the fake cancels the document and drops the connection):
  503 `einvoice_authority_unreachable`, *"… ask again"*. ETA now holds the document `Cancelled`, but
  it is still `valid` here and the invoice is still `sent`. Asking again, as the 503 said to, gave
  409 `einvoice_cancel_refused (IncorrectState): the document is Cancelled`, and every further attempt
  gave the same. **This was the defect.** The invoice could not be voided (the guard sees a live
  document), could not be cancelled (ETA refuses), and disagreed with ETA indefinitely. The remedy the
  503 named could never work (ADR-0334's class).

The fake ETA could not drop a cancel answer before this change, so the case had never been
exercised. It gained `dropNextCancelAnswers` (via `/__control`), which applies the cancellation and
then destroys the connection.

## Decision

### 1. A UAE debit note stays refused, now when it is written, with a remedy that works

PINT AE 1.0.4 genuinely has no debit-note document, so the refusal is kept.

- **The guard refuses it at write time.** `einvoiceGuard` refuses an `Invoice` write that makes the
  record a debit note (`document_type` becomes `debit_note`, on create or on update) while the
  tenant's active unit is UAE. The refusal is 422 `einvoice_debit_note_unsupported`. It fires before a
  number, a GL posting or a draft depends on the record. A Saudi debit note (ZATCA 383) and an
  Egyptian one (ETA type D) are unaffected, as is a tenant with no active unit.
  `EinvoiceGuardFacts` gains `activeJurisdiction`, read from the unit row the guard already selected.
- **The mapping still refuses at issue.** It is the backstop for a debit-note draft written before
  the tenant onboarded a UAE unit.
- **One sentence for both refusals.** `UAE_DEBIT_NOTE_REMEDY` in `einvoice-model.ts` says what
  PINT AE admits (380, 480; 381, 81; rule `ibr-cl-01`). It tells the user to record the further charge
  as an invoice (`document_type invoice`) and e-invoice that as a tax invoice, with the original
  invoice's number in its notes. The refusal catalog's English and Arabic entries say the same.
- **The remedy now reaches the e-invoice.** A UAE invoice's `notes` now go onto the document as
  `cbc:Note` (IBT-022), the slot a credit note's reason already used.
- `@crossengin/einvoicing` gains `PINT_AE_INVOICE_TYPE_CODES` and `PINT_AE_CREDIT_NOTE_TYPE_CODES`.
  These record the release's lists, so the absence of 383 is stated in code, not only in prose.

A debit note mapped to a 380 with a `BillingReference` was considered and not built. It passes the
schematron, but it is a new tax invoice, and calling it a debit note in this system would claim a
document type the UAE format does not have. Whether a UAE further charge is legally a new tax invoice
is the tenant's tax adviser's call. The ERP does not decide it by relabelling.

### 2. A cancellation ETA already took is recorded, not refused

`EtaFlow.cancel` no longer trusts an ETA refusal on its own. On any refusal it asks ETA for the
document's status. If ETA holds the document `cancelled`, the cancellation is recorded here (status
`cancelled`, message `cancelled_at_eta`, *"the document was already cancelled at ETA; recorded
here"*), and the route then voids the invoice. Any other status leaves the refusal standing. This
also covers a document cancelled through ETA's portal.

### 3. Asking the cancel route again is answered, not refused

When an invoice has no live document but its newest Egyptian document is `cancelled`, the route
answers **200** with `alreadyCancelled: true`. If the invoice is not yet `void` (the first answer
carried `voided: false`), it asks for the void again. With no cancelled Egyptian document it still
answers 409 `einvoice_state_unsupported`, now saying *"this invoice has no live Egyptian e-document to
cancel; …"* instead of the Saudi/UAE sentence. A missing reason is still 422 on a repeat.

## Verified live

Run on PostgreSQL 16.15 (`/usr/lib/postgresql/16/bin`), port 55625, in the compose order:

1. `initdb` with owner `crossengin` (superuser).
2. `deploy/supabase/00-uuidv7.sql`, plus `pgcrypto` and `unaccent`.
3. `crossengin apply --confirm` executed 1040 statements, 0 failed.
4. `deploy/postgres/roles/app-role.sql` reported *"crossengin_app is ready -- superuser=f
   bypassrls=f; DML on 133 of 158 catalog tables … owns 0 of them"*.
5. `eraser-role.sql` (no deletion role requested).
6. `operate-server document-indexes --pack erp-core` reported 68 of 68 enforced.

The API ran from `apps/operate-server/dist` as **`crossengin_app`**. Its boot line read *"[pg]
row-level security: role crossengin_app is confined on all 125 policied table(s)"*. It was started
with `--store pg --credential-login --platform-user-routes --admin-role erp_admin --einvoicing`,
with `EINVOICE_SECRET` in the environment. Three tenants were created with
`deploy/onboard-tenant.sh` (`live-sa`, `live-ae`, `live-eg`). Their e-invoicing settings were set
through `PUT /v1/admin/settings`, and every write went through the HTTP API as the tenant's own
`erp_admin`. The fakes ran on loopback: ZATCA `startFakeZatca` (55626), ETA `startFakeEta` (55627)
and the ASP `startFakeAsp` (55629).

### ZATCA CSID renewal (`renew-zatca`, ADR-0539)

- The fake issued the unit's certificate with `notAfter` 2027-01-05.
  `einvoice onboard-zatca` (OTP from `ZATCA_OTP`) passed all six compliance checks.
  `einvoice status --warn-days 30` printed *"WARNING: the certificate expires
  2027-01-05T00:00:00.000Z, in 17 day(s); renew it with 'operate-server einvoice renew-zatca' before
  then"* and **exited 1**. With `--warn-days 10` it printed *"certificate valid until … (17 days)"*
  and **exited 0**.
- Two B2B invoices were issued over HTTP and cleared at ICV 1 and 2. A third was issued with
  clearance down and answered 202, `pending`, ICV 3.
- `renew-zatca` with that document pending: *"refused: einvoice_renewal_documents_pending: 1
  document(s) signed under unit egs-1's current certificate are still pending; submit them first …"*,
  exit 1.
- `einvoice submit-pending` gave `examined 1: {"cleared":1}`.
- `renew-zatca` with OTP `999999`: *"refused: einvoice_csid_refused: ZATCA refused the request (400):
  Invalid-OTP"*, exit 1. The unit row was unchanged (`last_icv 3`, same chain-head prefix, same
  certificate md5).
- `renew-zatca` with the right OTP: *"production CSID renewed; certificate valid until
  2031-06-01T00:00:00.000Z / the chain continues from ICV 3"*, exit 0. Read as the owner afterwards,
  `last_icv` (3) and `last_invoice_hash` (prefix `VGzR3h0ak+0zMarJ`) were unchanged, while the
  certificate md5 (`a7941488…` → `c37c7618…`) and the sealed private key had changed.
- The next invoice cleared at **ICV 4** with `previous_invoice_hash` equal to ICV 3's
  `invoice_hash`. A debit note referencing the first invoice cleared at **ICV 5**: `InvoiceTypeCode
  name="0100000">383`, with `BillingReference` naming `INV-2026-00001`.
- Each document's XML was downloaded through `GET /v1/einvoicing/documents/{id}/xml` and checked with
  `verifyZatcaStamp`. ICV 1: stamp ok, signed by the **earlier** certificate. ICV 4 and 5: stamp ok,
  signed by the **renewed** certificate (byte-equal to the unit row's).
- The fake reported `chainProblems []` and one renewal, having received ICV 1–5 each with 200.
  `einvoice status` then printed *"certificate valid until 2031-06-01 … (1625 days)"* and exited 0.

### ETA cancellation (ADR-0545)

`einvoice onboard-eta` registered unit `eta-1`, against the fake's identity and API, with a test
e-seal from `createTestEtaSigner`. Each invoice below was issued over HTTP, came back `valid`, and was
`sent`.

**Before the fix** (as described in *What was measured*): repeat → 409 with the Saudi/UAE sentence;
lost answer → 503 and then 409 `IncorrectState` on every retry, invoice `sent`, local document
`valid`, ETA `Cancelled`.

**After the fix** (operate-server rebuilt, API restarted), 12 checks, all passing:

| Arm | Result |
|---|---|
| Cancel a valid invoice | 200 `voided: true`, document `cancelled`, invoice `void`, ETA `Cancelled` |
| The same cancel again, twice | 200 `alreadyCancelled: true, voided: true`, invoice still `void` |
| A cancel ETA refuses (`cancelWindowMs: 0`) | 409 `einvoice_cancel_refused`, `authorityCode: OperationPeriodOver` |
| … the invoice after that refusal | still `sent`, document `valid` here and `Valid` at ETA |
| … the refused cancel again | 409 `einvoice_cancel_refused`, invoice still `sent` |
| … a direct `POST /v1/invoices/{id}/void` | 409 `einvoice_void_refused` |
| A cancel whose answer is lost (`dropNextCancelAnswers: 1`) | 503 `einvoice_authority_unreachable`, invoice still `sent` |
| … asked again | 200 `voided: true`, invoice `void`, message `cancelled_at_eta` |
| … asked again with no reason | 422 `einvoice_cancel_reason_required` |

The case from the pre-fix run, left stranded by the lost answer (`INV-2026-00003`), was asked once
more on the fixed build. It came back 200, `voided: true`, `cancelled_at_eta`, and the invoice became
`void`. So a deployment that hit the defect recovers by asking again.

### UAE debit note (Decision 1)

- With unit `asp-1` registered (`EINVOICE_ASP_TOKEN`), an original invoice was issued, `accepted` by
  the fake ASP, and `sent`.
- `POST /v1/invoices` with `document_type: debit_note` answered **422
  `einvoice_debit_note_unsupported`** with the remedy sentence. No record was written.
- The further charge, written as an invoice with notes *"Further charge on INV-2026-00001: freight"*,
  was issued and `accepted`. Its document carries
  `<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode><cbc:Note>Further charge on INV-2026-00001:
  freight</cbc:Note>`.
- The official PINT AE 1.0.4 XSLT (`PINT-UBL-validation-preprocessed`,
  `PINT-jurisdiction-aligned-rules`) was run with Saxon-HE 12.5 over the downloaded XML. The
  original invoice and the further-charge invoice each had **0 failed assertions** in both. The same
  further-charge document with 383 had **1 fatal failed assertion, `ibr-cl-01`**.

### Unit tests

- `einvoice-guard.test.ts`: a UAE debit note is refused on create and on the update that turns a draft
  into one; Saudi, Egyptian and no-unit debit notes pass.
- `einvoice-eta.test.ts`: a lost cancel answer, then a retry that records the cancellation; an
  out-of-window refusal still refuses.
- `einvoice-service.test.ts`: a UAE invoice's notes become `cbc:Note` and pass
  `validatePintAeDocument`.
- `pint-ae.test.ts`: the type-code lists.
- Package results: `@crossengin/einvoicing` 61 tests. `apps/operate-server`'s e-invoicing files, 67
  tests. `@crossengin/operate-web` 3511 tests. `@crossengin/testing` 837 tests.

## Consequences

- A UAE tenant can no longer save a debit note at all. Before, it could save one that could never be
  sent. A UAE debit-note draft saved before this change still exists and is still refused at issue.
- A UAE invoice's `notes` now appear on its e-invoice. An invoice that carried internal notes before
  will show them to the buyer from now on.
- The cancel route's 200 body gains `alreadyCancelled` on a repeat. A refused cancel now costs one
  extra ETA status read.
- The fake ETA can drop a cancel answer.

## Alternatives considered

- **Issue a UAE debit note as PINT AE 380 with a `BillingReference`.** Schematron-valid, but rejected
  above: it would label a tax invoice as a document type the UAE format does not define.
- **Match ETA's refusal code (`IncorrectState`) instead of reading the status.** Rejected: the code
  is ETA's wording and could change, and a status read answers the question itself (is the document
  cancelled at ETA?) whatever the refusal said.
- **Answer a repeat cancel with 409 and a corrected sentence.** Rejected: the cancellation happened,
  and a client retrying after a lost answer needs a success it can act on, including the void it may
  still owe.

## Open questions

1. **Real authorities.** Nothing here reached ZATCA, ETA or an ASP. The renewal shape, ETA's refusal
   codes and its status response are as ADR-0539 and ADR-0545 read them.
2. **A UAE further charge's link to its original** is free text in the notes. A structured IBG-03
   reference on a UAE invoice would need a field the ERP's `Invoice` does not have for a plain invoice
   (`debit_note_of` is debit-note-only, and its guard refuses it elsewhere).
3. **A cancelled-then-reissued invoice.** The repeat path takes the newest cancelled Egyptian document.
   An invoice that was cancelled, failed to void, and was then issued again with a document that was
   rejected would be voided on a repeat cancel. That is still correct, because nothing is live, but it
   has not been run.
4. **The vendored specification.** The PINT AE code lists and schematron were downloaded for this
   check and are not vendored. A test reading them, rather than a constant pinning them, would notice
   a PINT AE release that adds a debit note.

## For CLAUDE.md

**A UAE debit note is refused when it is written, and an ETA cancellation can be asked again
(ADR-0550).** PINT AE 1.0.4's code lists admit invoice types 380/480 and credit-note types 381/81
(`ibr-cl-01`) and no debit note; this was checked against the official release and its XSLT run with
Saxon. So `einvoiceGuard` refuses `document_type: debit_note` on a tenant with an active UAE unit at
write time (422 `einvoice_debit_note_unsupported`, `UAE_DEBIT_NOTE_REMEDY`: write an invoice and name
the original in its notes), and a UAE invoice's `notes` now ride as `cbc:Note` (IBT-022). `EtaFlow.cancel`
reads ETA's status on any refusal and records a cancellation ETA already holds. Before, a lost cancel
answer stranded the invoice `sent` with a `valid` document that ETA held `Cancelled`, and every retry
was refused `IncorrectState`. The cancel route answers a repeat 200 `alreadyCancelled`, voiding again if
needed. ZATCA CSID renewal and ETA cancellation were verified live as `crossengin_app` against the
local fakes only.

## Addendum: the merge (2026-12-18)

Verified live after the merge on both stores as `crossengin_app`, against a UAE unit registered with
`operate-server einvoice register-asp`: creating a `debit_note` that names an issued invoice is
`422 einvoice_debit_note_unsupported` on `--store pg` and `--store pg-columns`, and on `pg-columns` a
PATCH turning a draft invoice into a debit note is refused the same way. (Without an issued invoice to
name, `debitNoteReferenceGuard`'s `debit_note_reference_invalid` answers first, which is the right
order: the reference is checked before the jurisdiction.)
