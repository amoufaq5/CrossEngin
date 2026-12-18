# ADR-0556: A UAE further charge names the invoice it follows

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0530 (ZATCA), ADR-0531 (UAE PINT AE), ADR-0539 (debit notes), ADR-0545 (Egypt ETA), ADR-0550 (UAE debit note refused) |

## Context

ADR-0550 checked PINT AE 1.0.4 and found no debit-note document: its invoice type codes are 380 and
480 and its credit-note type codes 381 and 81 (`ibr-cl-01`). So a UAE debit note is refused when it
is written (`422 einvoice_debit_note_unsupported`), and the remedy it gave was: record the further
charge as an ordinary invoice and **write the original invoice's number in its notes**.

That left its open question 2. The link between the further charge and the invoice it adds to was
free text. Nothing checked that the number named an invoice, that the invoice had been issued, or
that it belonged to the same customer. The buyer's system could not read it as a link, because a
note (IBT-022) is prose.

PINT AE does have a structured slot on an invoice for this: the preceding invoice reference,
IBG-03 (`cac:BillingReference/cac:InvoiceDocumentReference`, with the number IBT-025 and the issue
date IBT-026). ADR-0550 noted that the release's "Standard invoice - Extensive" example carries one
on a type-380 invoice. ERP Core's `Invoice` had no field to fill it from: `credit_note_of` is a
credit note's and `debit_note_of` a debit note's, and `debitNoteReferenceGuard` refuses
`debit_note_of` on anything else.

## What the specification says

Read from the official resources archive (`https://docs.peppol.eu/poac/ae/pint-ae/resources.zip`,
downloaded 2026-12-18, the release ADR-0531 and ADR-0550 used):

- `PINT-UBL-validation-preprocessed.sch`, rule context `cac:BillingReference`:
  - `ibr-055`: each IBG-03 must contain IBT-025 (the preceding invoice number);
  - `ibr-sr-07`: the same, as a syntax rule;
  - `ibr-sr-06`: at most one `InvoiceDocumentReference` per `BillingReference`.
- `ibr-073`: IBT-026 (the preceding invoice's issue date), like every date, must be `YYYY-MM-DD`.
- `PINT-jurisdiction-aligned-rules.sch`, `ibr-055-ae`, **requires** IBG-03 on a credit note
  (381 or 81) unless the reason code is `VD`. Nothing requires or forbids it on an invoice (380).
- `bis.pdf` §2.3.8, *Preceding invoice references*: BG-3 gives the invoice number and issue date,
  and the issue date "shall be provided in case the preceding invoice reference is not unique".

So an invoice may carry IBG-03, and when it does it must name the number. We always state the issue
date too, because invoice numbers reset yearly (`INV-{YYYY}-{SEQ:5}`) and the date makes the
reference unique.

## Decision

### 1. `Invoice.preceding_invoice_id`

ERP Core's `Invoice` gains `preceding_invoice_id`, an indexed reference to `Invoice`: the invoice
this ordinary invoice follows. It is a new field and not a reuse of `debit_note_of`, because
`debit_note_of` means "this document is a debit note against that invoice". A debit note posts and is
e-invoiced as a 383 in Saudi Arabia and as type D in Egypt, and `debitNoteReferenceGuard` refuses
the field on a plain invoice for exactly that reason. Reusing it would make one field mean two
things depending on the document type. The Arabic label is «الفاتورة السابقة».

The name ends in `_id` like ERP Core's other references (`account_id`, `invoice_id`), not in `_of`
like the two note fields. Those name what the document *is* ("a credit note of"). This one names a
relation between two invoices.

### 2. The guard: `precedingInvoiceGuard`

`precedingInvoiceGuard` (`packages/operate-runtime/src/preceding-invoices.ts`) is wired wherever a
manifest declares `Invoice.preceding_invoice_id` and `Invoice.document_type`. It holds the reference
on every write, whatever the deployment's e-invoicing, as `debitNoteReferenceGuard` does: a tenant
that onboards a UAE unit later must find its history issuable. It runs only when the value is new
or changed, or when an update changes the customer or currency beside a stored reference. Seven
named refusals, all 422 with `field: "preceding_invoice_id"` in the body:

| Code | When | Why |
|---|---|---|
| `preceding_invoice_unexpected` | the document is a credit or debit note | Each already names its original in its own field; a second field would give one document two answers to one question. |
| `preceding_invoice_self` | it names itself | An invoice cannot follow itself. |
| `preceding_invoice_unknown` | it names no `Invoice` in the workspace | There is nothing to state. |
| `preceding_invoice_not_an_invoice` | it names a credit or debit note | IBG-03 on an invoice names a preceding *invoice*. |
| `preceding_invoice_not_issued` | the named invoice is `draft` or `void` | A draft has no number the buyer holds, and a voided invoice was withdrawn. |
| `preceding_invoice_customer_differs` | the named invoice is another customer's | The reference is printed to *this* buyer. Another customer's invoice number and date would mean nothing to them, and disclose that invoice to the wrong party. |
| `preceding_invoice_currency_differs` | the named invoice is in another currency | A charge in another currency cannot be read against the invoice it follows. A UAE e-invoice is AED-only here anyway, and the rule is the debit-note guard's. |

A separate code per reason was chosen over the debit-note guard's single `…_invalid`. The person
reading the refusal has a different remedy in each case, and the refusal catalog can only name a
remedy per code (ADR-0495).

### 3. The PINT AE document states it

- **The routes read it.** `einvoice-routes.ts` reads the referenced invoice as the caller. The
  field is chosen from a map, `ORIGINAL_FIELD_BY_TYPE`: `credit_note_of` for a credit note,
  `debit_note_of` for a debit note, `preceding_invoice_id` for an invoice. It goes into the same
  `EinvoiceSourceRecords.original` slot, which now means "the invoice this document references".
- **The mapping states it.** `mapEinvoiceDocument`'s UAE branch states a type-380 invoice's
  original as `cac:BillingReference/cac:InvoiceDocumentReference` (`cbc:ID` the original's
  `invoice_number`, `cbc:IssueDate` its `issue_date`). The invoice keeps its own `DueDate`
  (`ibr-127-ae`) and its notes as `cbc:Note`. `buildPintAeDocument` already placed a
  `BillingReference` after `DocumentCurrencyCode` for either document type, so the builder in
  `@crossengin/einvoicing` needed no change.
- **Two issue-time backstops**, both `409 einvoice_preceding_invoice_not_issued`, with
  `precedingInvoiceId` in the body:
  - *In the mapping:* the original must be `sent`, `paid` or `overdue` when the follower is issued.
    The guard checked this when the reference was written, but the original may have been voided or
    returned to draft since. A reference to a withdrawn invoice is not one a buyer can read as a link.
  - *In `EinvoiceService.issue`, for the UAE:* if the original was e-invoiced, at least one of its
    documents must still stand (`statusAdmitsSending`). An original whose only e-invoice the ASP
    rejected is a document the buyer never received. An original with no document at all was issued
    before the workspace's unit existed, and its number and date still identify it, so it is
    admitted.
- **A credit note is unaffected.** Its `original` is the invoice it credits, which may be void,
  because a credit note is the remedy for a voided invoice. The preceding-invoice rule reads
  `original` only when the document is an invoice. A test pins this; mutating the type check fails
  it.

### 4. ZATCA and ETA documents are unchanged

A Saudi or Egyptian ordinary invoice with `preceding_invoice_id` set does not state it. ZATCA's
rules require `BillingReference` on a credit or debit note (BR-KSA-56), and ETA's `references` belong
to a credit or debit note. Neither is a rule this platform has checked against an invoice carrying
one. Emitting it risks a clearance rejection for no gain, since a Saudi or Egyptian further charge
has a real debit note (ADR-0539, ADR-0545). The ERP field is still held by the guard in those
jurisdictions. A test pins that a Saudi invoice with the field set carries no `BillingReference`.

### 5. The ADR-0550 remedy names the field

`UAE_DEBIT_NOTE_REMEDY`, which both the write-time refusal (`einvoiceGuard`) and the issue-time
backstop (the mapping) print, now says: *"record the further charge as an invoice (document_type
invoice) naming the original in preceding_invoice_id, and e-invoice that as a tax invoice, which
states the original as its preceding invoice reference (IBG-03)"*. The refusal catalog's English and
Arabic entries for `einvoice_debit_note_unsupported` name the *Preceding invoice* field and no
longer mention notes. `deploy/README.md`'s e-invoicing section says the same in one sentence.

### Catalog fence

The seven guard codes are declared in `refusal-codes.ts` as the vocabulary
`PRECEDING_INVOICE_REFUSALS`, since the guard's `error` is a shorthand property inside a helper.
`einvoice_preceding_invoice_not_issued` joins `EINVOICE_REFUSAL_CODES`. All eight have English and
Arabic entries, and the census passes both ways.

## Alternatives considered

- **Reuse `debit_note_of` on an ordinary invoice for the UAE.** Rejected. That field means "this is
  a debit note"; its guard refuses it on an invoice, and its value drives a 383 in Saudi Arabia and a
  type D in Egypt. Overloading it by jurisdiction would make the same record mean different things
  on two deployments.
- **Issue a UAE debit note as a 380 with a `BillingReference`.** ADR-0550 already rejected this: it
  would label as a debit note a document the UAE format does not define. This decision gives the
  same XML, but the ERP document is honestly an invoice.
- **One refusal code, as `debitNoteReferenceGuard` has.** Rejected for the catalog's sake; see the
  table above.
- **Require the original to have a standing e-invoice, always.** Rejected. An invoice issued before
  the workspace onboarded its UAE unit is a real tax invoice with a number the buyer holds; refusing
  to reference it would make every pre-onboarding invoice impossible to follow.
- **Emit `BillingReference` on Saudi invoices too.** Rejected for now; see Decision 4.

## Verified live

PostgreSQL 16 (`/usr/lib/postgresql/16/bin`), throwaway cluster under `/var/tmp/0556-pg`, set up in
compose order:

1. `deploy/supabase/00-uuidv7.sql`, plus `pgcrypto` and `unaccent`.
2. `crossengin apply --confirm` executed 1040 statements, 0 failed.
3. `app-role.sql` reported *"crossengin_app is ready -- superuser=f bypassrls=f; DML on 133 of 158
   catalog tables … owns 0 of them"*.
4. `operate-server document-indexes --pack erp-core` reported *"69 declared unique field(s) … 69
   enforced"*.

The API ran from `apps/operate-server/dist` as **`crossengin_app`**. Its boot line read
*"[pg] row-level security: role crossengin_app is confined on all 125 policied table(s)"*. It was
started with `--store pg --credential-login --platform-user-routes --admin-role erp_admin
--einvoicing` and `EINVOICE_SECRET` in the environment.

A tenant was created with `deploy/onboard-tenant.sh` (starter chart: 28 accounts). Its settings were
set through `PUT /v1/admin/settings` with the `ETag`. A UAE unit was registered with
`operate-server einvoice register-asp` against the local `startFakeAsp` on loopback. Every write
below went through HTTP as the tenant's own `erp_admin`.

**The original and the further charge:**

- The original invoice `INV-2026-00001` (one goods line, 100 + 5 VAT) was issued. The document was
  `accepted` by the fake ASP and the invoice `sent`.
- An invoice for the same customer with `preceding_invoice_id` = the original and notes
  *"Freight on INV-2026-00001"* answered 201 (`INV-2026-00005`). Issued: `accepted`, `sent`.
- Its XML, downloaded through `GET /v1/einvoicing/documents/{id}/xml`, carries
  `<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>`,
  `<cbc:Note>Freight on INV-2026-00001</cbc:Note>` and
  `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>INV-2026-00001</cbc:ID><cbc:IssueDate>2026-12-18</cbc:IssueDate></cac:InvoiceDocumentReference></cac:BillingReference>`.
- After the issue, a `PATCH` clearing the field was refused by the document lock (`invoice_locked`).

**Refusals at write time**, each 422 by name:

| Arm | Code |
|---|---|
| Naming a draft invoice | `preceding_invoice_not_issued` (`namedState: draft`) |
| Naming another customer's invoice (issued and `accepted`) | `preceding_invoice_customer_differs` |
| Naming a credit note | `preceding_invoice_not_an_invoice` (`namedDocumentType: credit_note`) |
| Naming an id that does not exist | `preceding_invoice_unknown` |
| A USD invoice naming the AED original | `preceding_invoice_currency_differs` |
| The field set on a credit note | `preceding_invoice_unexpected` |

A UAE debit note was still `422 einvoice_debit_note_unsupported`, now with the new remedy sentence
naming `preceding_invoice_id`.

**Schematron.** The official PINT AE 1.0.4 XSLT (`PINT-UBL-validation-preprocessed` and
`PINT-jurisdiction-aligned-rules`, from the resources archive above) was run with Saxon-HE 12.5
(from Saxonica's GitHub release; Maven Central answered 429 from this environment):

| Document | Failed assertions |
|---|---|
| The original | 0 in both |
| The further charge | 0 in both; the `cac:BillingReference` rule fired |
| Control: the further charge with `cbc:ID` removed from the reference | `ibr-055` and `ibr-sr-07` |
| Control: the reference's `IssueDate` as `18/12/2026` | `ibr-073` |

So the rules that govern the group do read the reference.

## Unit tests

- `preceding-invoices.test.ts` (9 tests): admits issued originals in all three states; refuses each
  of the seven cases; re-checks when an update moves the customer; leaves an unchanged update alone.
- `einvoice-service.test.ts` (+5 tests):
  - the reference is stated with the original's number and issue date, the invoice keeps its due
    date, has no `DiscrepancyResponse`, and passes `validatePintAeDocument`;
  - a preceding invoice with no e-invoice is admitted;
  - draft, void and only-rejected originals are refused;
  - a UAE credit note crediting a voided invoice still issues;
  - a Saudi invoice states no reference.
- `einvoice-guard.test.ts`: the UAE debit-note refusal names `preceding_invoice_id` and not the notes.

**Mutation checks**, each failing the tests named:

- dropping the mapping's `billingReference` (3 tests);
- dropping the service's standing-document check (1);
- dropping the mapping's state check (1);
- reading `original` for every type (the credit-note test);
- in the guard: dropping the shared-field check (2), the shared-field re-check on update (1), the
  self check (1), and the document-type check (1).

**Package results:**

| Package | Tests | Typecheck |
|---|---|---|
| `@crossengin/operate-runtime` | 2349 | clean |
| `apps/operate-server` | 7930 | clean |
| `@crossengin/testing` | 837 | clean |
| `@crossengin/operate-web` | 3578 | clean |
| `@crossengin/pack-erp-core` | 69 | clean |

Five figures in `operate-runtime`'s OpenAPI and record-query tests moved by the new filterable field:

- list parameters 2015 → 2024;
- filter parameters 1764 → 1773, in two tests;
- own/resolved fields 483/699 → 484/700;
- the Invoice record-query fields gain `preceding_invoice_id`.

## Consequences

- ERP Core's `Invoice` has a new nullable column. On `--store pg` nothing is needed. On
  `--store pg-columns` the owner's `column-schema` step adds it on the next `up`.
- A UAE invoice that names its original now carries IBG-03. One that only names it in its notes
  still issues as before, with the note.
- Following an invoice is checked on every deployment, not only an e-invoicing one.

## Open questions

1. **Real ASPs.** Nothing here reached an accredited service provider. The XML passes the official
   schematron; whether a given ASP or the FTA (corner 5) treats a 380 with IBG-03 as the further
   charge a debit note would have been is the tenant's tax adviser's call, as ADR-0550 said.
2. **One preceding invoice.** PINT AE allows IBG-03 to repeat (one `InvoiceDocumentReference` per
   group). A further charge spanning several invoices can name only one here. A list field would
   need its own guard semantics.
3. **Concurrency.** The guard reads the original without a lock, as `debitNoteReferenceGuard` does.
   A concurrent void of the original between the write and its commit is not refused at write time.
   The issue-time backstop catches it before the e-invoice states it.
4. **Saudi and Egyptian invoices.** Whether ZATCA or ETA accept a reference on an ordinary invoice
   was not checked against their validators. Decision 4 leaves them unchanged until it is.
5. **The console.** The field is rendered by the generic, schema-driven record form as a reference
   picker. There is no invoice-specific affordance ("add a further charge to this invoice") that
   pre-fills it.

## For CLAUDE.md

**A UAE further charge names the invoice it follows (ADR-0556).** ERP Core's `Invoice` gains
`preceding_invoice_id`, an indexed reference to `Invoice`. `precedingInvoiceGuard` holds it on every
write, refusing by name (422):

- `preceding_invoice_unexpected` (on a credit or debit note);
- `preceding_invoice_self`;
- `preceding_invoice_unknown`;
- `preceding_invoice_not_an_invoice`;
- `preceding_invoice_not_issued` (draft or void);
- `preceding_invoice_customer_differs`;
- `preceding_invoice_currency_differs`.

A UAE invoice naming one states it as PINT AE's preceding invoice reference (IBG-03, `cbc:ID` and
`cbc:IssueDate`). Issuing it is refused `409 einvoice_preceding_invoice_not_issued` when the original
has since been voided or drafted, or when its only e-invoice was rejected. An original with no
e-invoice (issued before onboarding) is admitted. ZATCA and ETA invoices do not state it.
ADR-0550's remedy now names the field instead of the notes. Verified live as `crossengin_app`
against a fake ASP; the XML passes the official PINT AE 1.0.4 schematron (Saxon-HE 12.5).
