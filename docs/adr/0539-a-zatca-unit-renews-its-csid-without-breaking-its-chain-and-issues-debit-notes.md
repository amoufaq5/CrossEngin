# ADR-0539: A ZATCA unit renews its CSID without breaking its chain, and issues debit notes

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0530 (ZATCA clearance and reporting), ADR-0531 (UAE PINT AE), ADR-0538 (retained e-invoices), ADR-0301 (secrets never on argv), ADR-0419 (document locks), ADR-0500 (automation notices) |

## Context

ADR-0530 onboarded a ZATCA unit once and left two gaps it named itself.

**A production CSID expires and nothing could renew it.** ZATCA issues the production certificate
with a validity period; when it lapses the unit can neither stamp nor submit, and Saudi B2B invoices
stop clearing. The only way back was onboarding a **new** unit, which starts a new invoice counter
(ICV) and previous-invoice-hash (PIH) chain. The chain is per device: ZATCA's Guideline says each EGS
unit's documents are linked and that generation order matters. A device that restarts its chain on
renewal produces a gap the authority can see. And nothing said a certificate was close to expiring.
The certificate's `notAfter` was stored and never read.

**A debit note could not be issued.** The builder in `@crossengin/einvoicing` already supported
ZATCA's type 383. But `Invoice.document_type` admitted `invoice` and `credit_note` only,
`meta.einvoice_documents.document_type` carried the same two-value CHECK, and the mapping had no arm
for it. A supplier charging more after delivery (freight, a price correction) had no compliant
document.

The renewal call itself is ZATCA's `PATCH /production/csids`. It takes a new CSR in the body, the OTP
the taxpayer reads from the Fatoora portal in an `OTP` header, and Basic authentication with the
**current** production CSID (binary security token and secret), at `Accept-Version: V2`. The source
is ZATCA's developer documentation as implemented in Odoo's `l10n_sa_edi` module
(`_l10n_sa_api_renew_production_CSID`). It has **not** been exercised against ZATCA from this
environment.

## Decision

### 1. `operate-server einvoice renew-zatca` renews in place

The command takes `--tenant`, the CSR fields (`--common-name`, `--branch`, `--location`,
`--industry`; `--serial` optional and defaulting to the unit's recorded EGS serial), and the OTP from
**`ZATCA_OTP` only** (ADR-0301: an OTP is a credential and argv is readable through `ps`). It refuses
`--unit`, `--environment` and `--endpoint`: a renewal is of the active unit, in the environment and at
the endpoint it was onboarded with.

`EinvoiceService.renewZatcaUnit`:

1. Refuses a workspace with no active unit (`einvoice_unit_absent`), a UAE unit
   (`einvoice_unit_jurisdiction`, since an ASP unit holds no CSID), a unit with no production CSID
   (`einvoice_unit_not_ready`), a serial other than the one the unit was onboarded with
   (`einvoice_csr_invalid`; a renewal names the same device), and incomplete seller settings
   (`einvoice_seller_incomplete`).
2. Refuses while documents signed under a **still-valid** certificate are pending
   (`einvoice_renewal_documents_pending`, 409). Submitting them first keeps every document submitted
   under the CSID of the certificate that stamped it. The check runs twice: once before any lock, so a
   refusal is cheap, and again **under the unit's lock**. Issuance takes the same lock to sign, so a
   document signed between the two reads is seen rather than left pending under a certificate about
   to be replaced.
3. If the certificate has **already expired**, the pending documents cannot be submitted under it,
   so the order is not available. The renewal proceeds and reports how many documents will be
   submitted with the renewed CSID.
4. Under `SELECT … FOR UPDATE` on the unit row, the lock issuance already takes, it generates a new
   secp256k1 key and CSR, calls ZATCA with the current production CSID, and writes **only**
   `certificate`, `private_key_sealed` and `production_token_sealed`. Both secrets are sealed as at
   onboarding. **The chain head is not touched**: `last_icv` and `last_invoice_hash` stay, so the next
   document carries the next ICV and the previous document's hash as its PIH. A refused ZATCA call
   (`einvoice_csid_refused`, 502, carrying ZATCA's messages) rolls back and changes nothing.

### 2. A certificate's expiry is said before it bites

`einvoiceCertificateStanding(certificate, now, warnDays)` reads `notAfter` from the stored PEM with
`node:crypto`'s `X509Certificate`. It answers `valid`, `expiring` (fewer than `warnDays` days left,
default `EINVOICE_CERTIFICATE_WARN_DAYS = 30`) or `expired`, and `null` for no certificate or one it
cannot parse. Two readers:

- **`operate-server einvoice status`** prints the validity, a `WARNING` naming `renew-zatca` when the
  certificate is expiring or expired, and **exits 1** in that case, so a cron wrapper can alert on it.
  `--warn-days` (1..3650) moves the threshold, and the JSON form carries `certificate`.
- **Boot**: `einvoice-wiring.ts` surveys every tenant's active unit in the background
  (`surveyEinvoiceCertificates`, ceiling `EINVOICE_CERTIFICATE_SURVEY_CEILING = 5000`). It covers
  tenant statuses `active`, `suspended`, `archived` and `pending_deletion`, because a read-only tenant's
  invoices still need clearing once it is restored. It logs one warn line per expiring or expired
  unit, an error line per tenant it could not read (never counted as healthy), and an info summary. No
  `node.ts` change: the survey is part of the existing e-invoicing wiring.

### 3. A debit note is an `Invoice` with `document_type: "debit_note"`

- `erp-core`'s `Invoice.document_type` enum gains `debit_note`, and `Invoice.debit_note_of` (a
  reference to `Invoice`, indexed) names the invoice it adjusts, beside `credit_note_of`. Arabic labels
  are added for both.
- `debitNoteReferenceGuard` (`operate-runtime/src/debit-notes.ts`) is wired by `compileOperateServer`
  when the manifest declares both fields. It refuses a debit note with no reference
  (`debit_note_reference_required`), a reference on a document that is not a debit note
  (`debit_note_reference_unexpected`), and a reference to an invoice that is missing, is itself not a
  plain invoice, is not in a state that can be adjusted (`sent`, `paid`, `overdue`), or disagrees on
  `account_id` or `currency` (`debit_note_reference_invalid`). All are 422. An update that does not
  change the two fields is not re-checked.
- The e-invoice mapping issues ZATCA type 383 with a `BillingReference` to the original and the
  note's reason. It refuses `einvoice_debit_reference_required` and `einvoice_debit_reason_required`
  (the reason is required by ZATCA for credit and debit notes alike) before any counter is spent.
- **UAE**: the PINT AE builder supports only invoice and credit note, so a debit note on an ASP unit
  is refused `einvoice_debit_note_unsupported` (422) rather than sent as an invoice.
- `meta.einvoice_documents.document_type`'s CHECK widens to three values. On an existing database the
  reconciler plans it as a guarded `replace_column_check`, because the live constraint implies the
  declared one (ADR-0363).

The refusal codes are in `operate-web`'s refusal catalog in English and Arabic.

### The fake ZATCA keys a chain by unit

`einvoice-fakes.ts` keyed each chain by certificate, which would have hidden exactly the defect a
renewal can cause. It now keys the chain by EGS unit, accepts a document stamped by any certificate it
issued to that unit, retires the previous production token on renewal (a retired token gets 401), and
records renewals in `/__state`. A renewal that restarted the ICV or broke the PIH would show as a chain
problem there. A test control sets the issued certificates' `notAfter`.

## Consequences

- A Saudi unit outlives its certificate with an unbroken chain. Pending documents are submitted under
  the certificate that stamped them whenever that is still possible.
- `einvoice status` exits 1 on an expiring certificate. An existing cron job treating any non-zero exit
  as failure will now alert 30 days before expiry, which is the point.
- `debit_note` is a new `Invoice.document_type` value. It is visible to every pack extending `erp-core`
  and adds nine filter parameters (`debit_note_of` is indexed) to the invoice list operation in the API
  description.
- The renewal holds the unit lock across a ZATCA HTTP call, which blocks issuance for that unit for
  the call's duration. Renewal is rare and operator-run, so this is accepted.

## Alternatives considered

- **Onboard a new unit on expiry.** Refused: it restarts the ICV and PIH chain, which the authority
  sees as a gap, and it leaves the old unit's pending documents with no unit to submit them.
- **Allow renewal with documents pending under a valid certificate.** Refused: those documents would
  then be submitted under a different CSID than the certificate that stamped them. Whether ZATCA
  accepts that is unknown, and the order that avoids the question is cheap.
- **Take the OTP as a flag.** Refused (ADR-0301).
- **A debit note as a negative-quantity invoice line.** Refused: ZATCA has a distinct type (383) and a
  billing reference, and a negative invoice is not one.

## Verification

Unit: `einvoice-renewal.test.ts` (standing and survey; refusal while pending, including a document
signed between the two reads; wrong OTP changes nothing; another device refused; renewal keeps the
chain with the fake reporting no chain problem; the retired CSID gets 401; an expired certificate
renews with documents pending and submits them under the new CSID; UAE and absent units refused; a
type-383 debit note clears; debit refusals spend no counter; the UAE debit refusal),
`einvoice-command.test.ts` (the command's flags, the OTP from the environment only, `status
--warn-days` and its exit code), and `debit-notes.test.ts` (the guard). Counts moved in `operate-runtime`'s
list-parameter, schema and record-query pins.

### Verified live

PostgreSQL 16, as the confined `crossengin_app` role, with the CLI subprocesses against the local fake
ZATCA:

- `einvoice onboard-zatca` (OTP from `ZATCA_OTP`) made the unit active. `einvoice status` printed
  *"WARNING: the certificate expires 2027-01-05T00:00:00.000Z, in 18 day(s); renew it with 'operate-server
  einvoice renew-zatca' before then"* and exited 1.
- Two B2B invoices cleared (ICV 1, 2). A third was left pending with clearance down, and `renew-zatca`
  then refused `einvoice_renewal_documents_pending` naming one document. `submit-pending` cleared it.
- `renew-zatca` with a wrong OTP: `einvoice_csid_refused: ZATCA refused the request (400): Invalid-OTP`,
  exit 1. With the right OTP: *"production CSID renewed; certificate valid until 2031-06-01 … the chain
  continues from ICV 3"*.
- After renewal the stored chain head was unchanged and the certificate and sealed key had changed.
  The next invoice carried ICV 4 with the previous document's hash as its PIH and cleared. A debit note
  referencing the first invoice went out as type 383 at ICV 5 and cleared.
- The fake reported no chain problems and one renewal, and `status` exited 0 showing 1,626 days left.

Not verified live: the debit-note guard over HTTP (unit-tested only), and anything against ZATCA's
real sandbox or SDK validator.

## Open questions

1. **ZATCA's real renewal endpoint.** The request shape comes from ZATCA's documentation as Odoo
   implements it and has not been sent to ZATCA. Whether ZATCA accepts a document stamped under the
   previous certificate after renewal is also untested; the order in Decision 1.2 is what keeps the
   answer from mattering.
2. **Compliance CSID renewal.** Only the production CSID is renewed. A compliance CSID is used once
   at onboarding.
3. **No route.** Renewal is a CLI subcommand because it needs the OTP. A console page would need a
   way to carry an OTP that does not end in a log.
4. **The survey is boot-only.** A long-running server warns once per boot. A daily job would repeat
   it, and `einvoice status` from cron is the current answer.
5. **UAE debit notes.** They wait for a PINT AE document type, or an ASP that accepts a debit note.

## For CLAUDE.md

**A ZATCA unit renews its production CSID in place, and a debit note is an e-invoice (ADR-0539).**
`operate-server einvoice renew-zatca` (OTP from `ZATCA_OTP` only; refuses `--unit`, `--environment`
and `--endpoint`; the serial must be the unit's own) calls `PATCH /production/csids` with the current
production CSID. Under the unit's `FOR UPDATE` lock, which issuance also takes, it replaces only the
certificate and the sealed key and token. The ICV and PIH chain continues. It refuses
`einvoice_renewal_documents_pending` while documents signed under a still-valid certificate are
pending, asked again under the lock. An expired certificate renews regardless and reports the pending
count. `einvoiceCertificateStanding` reads `notAfter`. `einvoice status` warns within `--warn-days`
(default 30) and exits 1, and boot surveys every tenant's unit in the background. The renewal call has
**not** been sent to ZATCA. `Invoice.document_type` gains `debit_note` with `debit_note_of` (guarded by
`debitNoteReferenceGuard`). The mapping issues ZATCA type 383 with a billing reference and a required
reason, and refuses a UAE debit note (`einvoice_debit_note_unsupported`, since PINT AE has no such
type). `meta.einvoice_documents.document_type` admits three values. The fake ZATCA keys its chain by
unit, so a renewal that restarted the chain would show.
