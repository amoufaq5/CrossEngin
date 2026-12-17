# ADR-0542: A Saudi invoice is cleared or reported by ZATCA before it counts

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0543 (UAE PINT AE), ADR-0301 (secrets never on argv), ADR-0338 (per-tenant derived keys), ADR-0346 (AES-256-GCM sealing), ADR-0347 (envelope keys), ADR-0373 (unreadable rows), ADR-0419 (document locks), ADR-0430 (job handlers), ADR-0500 (automation notices) |

## Context

A business registered for VAT in Saudi Arabia must issue its invoices through ZATCA's e-invoicing
platform ("FATOORA", Phase 2, the integration phase). The ERP had an `erp-core-einvoice-submission`
job declared since Phase 1, triggered by an event nothing emitted (`erp.invoice_issued`) and served
by no handler, and no e-invoicing code of any kind.

What Phase 2 requires, read from ZATCA's own documents (the XML Implementation Standard of
2023-05-19, the Security Features Implementation Standards of 2022-06-24, the E-invoicing Detailed
Technical Guideline and the Developer Portal manual):

- Each document is UBL 2.1 XML with ZATCA's extensions: invoice type 388 / 381 (credit note) / 383
  (debit note), a transaction-type code saying *standard* (B2B, `01…`) or *simplified* (B2C,
  `02…`), a UUID, an **invoice counter (ICV)** and the **previous invoice hash (PIH)**.
- Each document is **stamped**: the invoice hash is SHA-256 over the C14N 1.1 canonical form with the
  UBL extensions, the QR reference and the signature removed; it is signed with ECDSA on secp256k1
  under the key whose certificate ZATCA issued (the CSID), inside an XAdES signature whose signed
  properties carry their own digest.
- Each document carries a **QR code**: a TLV of seller name, VAT number, time, total, VAT total, the
  hash, the signature, the public key, and for a simplified invoice the CA's signature over the
  certificate.
- **A standard invoice is cleared before it is given to the buyer**: ZATCA validates and returns the
  cleared document. **A simplified invoice is reported within 24 hours** after it is issued.
- **One chain per EGS unit**: the Guideline says "Taxpayers must generate documents in a single
  sequence per EGS … this sequence applies to both Standard (B2B) and Simplified (B2C) documents", and
  "the PDH must be maintained even in the case of documents which were rejected … as the platform
  does record the document hash of rejected submissions". It also says documents "need not be
  submitted in the same sequence as they were generated as long as the PDH … always refers to … the
  last document that was generated"; the sequence is validated in ZATCA's backend.
- **Onboarding**: a one-time password from the FATOORA portal (valid one hour) authorises a CSR for a
  compliance CSID; six compliance checks (standard and simplified invoice, credit note, debit note)
  must pass; the compliance CSID then obtains the production CSID.

## Decision

E-invoicing is built as a pure package plus a serving layer, off by default behind `--einvoicing`.

**`@crossengin/einvoicing`** (new, no dependencies beyond Node's crypto) builds and validates the
documents: a small XML tree with C14N 1.1 serialisation, a DER writer, the ZATCA invoice builder and
stamper (hash, XAdES signature, QR TLV), the CSR builder with ZATCA's certificate-template extension,
a validator for 55 of ZATCA's business rules (`ZATCA_RULES_CHECKED`), the chain arithmetic, a QR
encoder, and a fake CA for the tests. It holds no state and does no I/O.

**The serving layer** (`apps/operate-server/src/einvoice-*.ts`):

- **Two catalog tables**, tenant-scoped with RLS: `meta.einvoice_units` (one per EGS unit: the
  jurisdiction, environment, endpoint, status, certificate, sealed secrets, and the chain head —
  `last_icv`, `last_invoice_hash`, starting at genesis) and `meta.einvoice_documents` (one per
  issued document: kind, type, ICV, UUID, PIH, hash, the submitted XML and the authority's XML, the
  QR, status, the authority's messages, attempts and the reporting deadline). A partial unique index
  allows one active unit per tenant, another one ICV per unit, and a third one live (non-rejected)
  document per invoice.
- **The chain is serialised by a row lock.** `issueOnChain` takes `SELECT … FOR UPDATE` on the unit,
  builds, stamps and validates the next document, inserts it and advances the head in **one**
  transaction. A refusal before the insert rolls back and spends no counter. A rejected document
  keeps its link (the next document chains from its hash, as ZATCA requires). Two concurrent issues
  of one invoice meet the live-document unique index, and the loser answers 409
  `einvoice_issue_in_progress`. Submission happens after the commit, outside the lock, because
  submission order does not matter.
- **The invoice lifecycle is gated, not rewritten.** A write guard reads the e-invoice records in the
  same transaction as the write (through the ambient transaction): on a tenant with an active unit,
  an invoice may enter `sent` only when its live e-invoice allows it (a standard one only once
  **cleared**; a simplified one once stamped); a `void` of an e-invoiced invoice is refused
  (`einvoice_void_refused` — the remedy is a credit note); and the invoice and its lines are frozen
  while a live e-invoice exists (`einvoice_document_frozen`). The GL still posts at `send`, so a
  standard invoice posts only after clearance and a refused clearance posts nothing. A tenant
  without a unit is untouched.
- **One route does the act**: `POST /v1/einvoicing/invoices/{id}/issue` reads the invoice, its
  lines, the buyer and the tax codes **as the caller**, issues the document, clears a standard one,
  dispatches `invoice.send` as the caller, and reports a simplified one. A buyer with a VAT number
  gets a standard invoice, one without a simplified invoice. The header totals must equal the
  document's computed totals (`einvoice_totals_mismatch`), only SAR is e-invoiced for Saudi
  Arabia, and a credit note must reference the invoice it corrects and state a reason. A rejected
  document is a 422 with ZATCA's messages, stays visible on the invoice, and records an ADR-0500
  notice for the workspace's administrators (`automation.einvoice_rejected`).
- **The job submits what could not be reached.** `erp-core-einvoice-submission` is scheduled
  (`*/15 * * * *`) instead of event-triggered, because submission is a queue it drains, not a
  reaction to one event; it submits the tenant's pending documents oldest first and fails
  `einvoice_reporting_overdue` (non-retryable, so the ADR-0500 notice fires) when a simplified
  document is past its 24 hours. A clearance that answers 303 (clearance switched off by ZATCA) is
  reported instead.
- **The operator onboards a unit**: `operate-server einvoice onboard-zatca` generates the key, builds
  the CSR, obtains the compliance CSID with the OTP from `ZATCA_OTP`, passes the six compliance
  checks on a chain of its own (so the production chain starts at genesis), and obtains the
  production CSID. It resumes from the step that failed. `status` and `submit-pending` are the other
  actions.
- **The record page shows it**: an E-invoice panel on the invoice page with the status, the
  authority's messages, the QR code (rendered as SVG from module rows the server computes), the
  submitted and cleared XML to download, and the Issue / Retry button.

**Key storage.** The private key, the compliance and production CSID tokens and secrets, and (for the
UAE) the ASP token are **sealed** with AES-256-GCM under a key derived per tenant —
HKDF-SHA256(`EINVOICE_SECRET`, salt = tenant id, info `crossengin.einvoice-sealing.v1`), the
construction ADR-0338 and ADR-0346 use — with the tenant, unit and field as associated data, so a
sealed value cannot be moved to another tenant, unit or column. `EINVOICE_SECRET` comes from the
environment only, is refused when weak, and is never on argv; nor is the OTP. The certificate is
stored in the clear (it is public). Losing the secret makes every unit unusable until re-onboarded,
which is the stated cost of storing nothing else.

## Alternatives considered

- **A stored data key per tenant (ADR-0347's envelope).** Pros: shreddable separately. Cons: a second
  table and lifecycle for keys that are already destroyed with the tenant's rows. Why not: the unit
  row is erased with the tenant (Article 17), which shreds the sealed key with it.
- **E-invoice state as fields on `Invoice`.** Pros: visible in the entity. Cons: every pack's
  manifest gains seven fields, a client could write them, and the authority's XML (up to tens of KB)
  would sit in the entity document. Why not: the e-invoice is the platform's record of an act, kept
  in its own table and read by a guard.
- **Event-triggered submission on `invoice.sent`.** Why not: a standard invoice must be cleared
  *before* it is sent, so the event comes too late, and a queue that a person or the job drains is
  what a retry needs.
- **Serialising submissions per unit.** Considered after the live run showed reports arriving out of
  ICV order under concurrency. Refuted by the Guideline (order of submission does not matter, order of
  generation does); the fake ZATCA's chain check was corrected to compare neighbours by ICV.

## Consequences

- **Positive:** a Saudi workspace can issue standard and simplified invoices and credit notes that
  pass the structural checks we can run, with the chain correct under retries and concurrency, and an
  invoice cannot be sent past a missing clearance.
- **Negative:** nothing has been run against ZATCA's real sandbox or ZATCA's SDK validator (no
  credentials, and the official SDK download was not reachable from here); the rules are a subset.
  Debit notes are produced only as compliance samples; the ERP has no debit-note document. CSID
  renewal is a new onboarding. A cleared invoice's XML is erased with the tenant.

## Verification

- **Against primary specs:** the invoice hash and the signed-properties digest of live-issued standard,
  simplified and credit-note documents recomputed independently with lxml's C14N (both true); the CSR
  verified with `openssl req -verify`; the QR encoder cross-checked against python-qrcode 8.3.1 on 8
  fixtures; the QR rendered in the console decoded with OpenCV back to tags 1–8 (standard) with the
  seller, VAT number, local time, total and VAT total.
- **Tests:** 44 in the package, 14 service tests against a local fake ZATCA and fake ASP (onboarding,
  clearance, reporting, rejection with re-issue on the next link, outage then retry, eight concurrent
  issues with consecutive ICVs, refusals), 7 guard tests, 9 command tests.
- **Live, PG 16 as `crossengin_app`, the real server with `--einvoicing` and the job fleet, against
  the local fakes:** onboarding refused on a wrong OTP and completed with six compliance checks;
  `send` refused `einvoice_issue_required`; a standard invoice cleared (ICV 1) then sent; a simplified
  one reported with a 24-hour deadline; a rejection shown with ZATCA's messages and a notice to the
  administrators, re-issued on the next link; a credit note cleared; void and edit of a cleared
  invoice refused; with ZATCA down, two simplified invoices sent and pending and a standard one held
  in draft (edit refused `einvoice_document_frozen`, send refused `einvoice_clearance_pending`); the
  scheduled job at the next quarter hour cleared and reported all three with their ICVs unchanged;
  six concurrent issues plus a duplicate gave six consecutive ICVs and one 409, and their reports
  reached the fake out of ICV order with the generation chain intact; after an outage two parallel
  `submit-pending` runs left every document reported once (nothing excludes them from each other: a
  document submitted twice carries the same ICV and hash, and only the first outcome is recorded,
  because the write is guarded on `status = 'pending'`); every document's PIH equals the previous
  document's hash, including across the rejected one; one GL entry per sent invoice.

## Open questions

1. Run the ZATCA SDK validator (`fatoora -validate`) and the real developer-portal sandbox before
   production; neither was reachable from this environment.
2. CSID renewal through `/production/csids` with the current CSID (PATCH), instead of a new unit.
3. Retention: ZATCA requires the taxpayer to keep e-invoices; the documents are erased with the
   tenant like the tenant's own invoices (they are not in a statutory retention set), so an exiting
   tenant must export first.
4. The ERP has no debit-note document (383), and a simplified invoice's buyer details are not
   collected.
5. A simplified document's reporting deadline is enforced by the job's failure notice, not by a
   refusal.
