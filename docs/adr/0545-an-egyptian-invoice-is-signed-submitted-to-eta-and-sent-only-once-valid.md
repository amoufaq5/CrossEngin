# ADR-0545: An Egyptian invoice is signed, submitted to ETA, and sent only once ETA reports it valid

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0530 (ZATCA, and the shared serving layer, sealed secrets and write guard), ADR-0531 (UAE), ADR-0301, ADR-0500, ADR-0532 |

## Context

Egypt's Tax Authority (ETA) runs a clearance-style e-invoicing system for business-to-business
invoices. Read from ETA's published SDK (sdk.invoicing.eta.gov.eg: the document v1.0 reference, the
"Document Serialization Approach", the signature-creation guide, the API reference for login,
submit, get-document, cancel and search, and the published sample documents):

- A taxpayer system authenticates with **OAuth2 client credentials** against ETA's identity service
  (`POST /connect/token`, scope `InvoicingAPI`, a one-hour token). The client id and secret are issued
  per ERP system in ETA's portal.
- A document is **JSON** (document type `I`, `C` or `D`, version `1.0`): issuer and receiver with
  addresses, the 4-digit activity code, the internal ID, lines carrying a registered item code (GS1 or
  ETA's own EGS), unit type, quantity, amounts to five decimals, per-line taxable items (tax type
  `T1`..`T20` with a subtype and rate), document totals, and `references` (the ETA UUIDs a credit or
  debit note corrects).
- It is signed with a **CAdES-BES** detached CMS signature over the SHA-256 of a **canonical
  serialisation**: property names upper-cased and quoted, every simple value quoted (number literals
  kept as written), and an array written as its name followed by each element under that name again.
  The signing key is a qualified e-seal on a hardware token issued by an Egyptian CA (Egypt Trust,
  MCDR, Fixed Misr); the certificate names the taxpayer as `organizationIdentifier = VATEG-<RIN>`.
- `POST /api/v1.0/documentsubmissions` answers 202 with each document accepted (ETA assigns a
  26-character UUID and a 42-character long ID) or rejected synchronously with structured errors; an
  identical payload within ten minutes is refused `DuplicateSubmission`. Validation is then
  **asynchronous**: `GET /api/v1.0/documents/{uuid}/raw` answers `Submitted`, `Valid`, `Invalid`,
  `Rejected` (by the receiver) or `Cancelled`, with the failing validation steps.
- A valid document may be **cancelled** by the issuer within a window set by law, with a reason
  (`PUT /api/v1.0/documents/state/{uuid}/state`); ETA refuses outside the window
  (`OperationPeriodOver`) and while a valid note still references it (`ActiveReferencingDocuments`).

The platform already e-invoices Saudi and UAE invoices (ADR-0530, ADR-0531) through one serving
layer: a per-tenant `meta.einvoice_units` row with its secrets sealed under `EINVOICE_SECRET`, a
`meta.einvoice_documents` row per issued document, a write guard that refuses sending an invoice the
authority has not accepted, a scheduled job that drains pending documents, and an operator CLI. Egypt
differed from both in four ways that decide the design: there is **no hash chain** (ETA links nothing
document to document), validation is **asynchronous** after acceptance, the signed bytes are a
**JSON canonical form** rather than XML C14N, and a document can be **cancelled** at the authority.

## Decision

Egypt is a third jurisdiction (`EG`) on the existing serving layer, with its own builder, signer,
client and flow. Business-to-business invoices, credit notes and debit notes are e-invoiced; the
business-to-consumer **e-receipt** (a separate ETA system with its own POS registration) is declined.

**The package (`@crossengin/einvoicing`, pure).** `eta-json.ts` is a JSON model that keeps number
literals as written (`parseEtaJson`), because the canonical form quotes a number exactly as the
document wrote it and a round-trip through `Number` would change the signed bytes; `etaCanonical` is
the serialisation. It reproduces **ETA's own published canonical sample byte for byte** (fixture
`one-doc-serialized.json.txt`, from ETA's SDK). `eta-document.ts` builds the unsigned v1.0 document
from typed input, computes each line and the totals in exact decimal arithmetic (amounts to five
places; per-line tax `round2(round2(net) × rate)`, matching the ERP's own recognition so the two
agree to the piastre), validates eleven named rules (`ETA_RULES_CHECKED`) and attaches the
signature. `eta-cades.ts` signs and verifies the CAdES-BES (signed attributes contentType,
signingTime, messageDigest, signingCertificateV2; DER-sorted), and **verifies ETA's published sample
signature** over ETA's published canonical sample. That check found that the sample's certificate
names `VATEG-313717919` — the sample's *receiver*, not its issuer — so a signature that verifies is
not evidence the issuer signed it; the flow therefore also compares the certificate's RIN with the
issuer's.

**Settings and records.** `einvoicing.eta` holds the issuer as registered with ETA (9-digit RIN,
4-digit activity code, branch ID, governorate, region/city, street, building number; postal code,
floor and room optional). ERP Core gains `Account.governorate`, `InvoiceLine.item_code_type` (GS1,
EGS), `item_code`, `unit_type`, and `TaxCode.eta_tax_type` (T1..T20) and `eta_tax_subtype`, all
labelled in Arabic.

**Mapping refuses by name.** `einvoice-eta-mapping.ts` turns an invoice into document input and
refuses rather than guesses: no issuer settings (`einvoice_seller_incomplete`), a currency other than
EGP (`einvoice_currency_unsupported` — ETA's `unitValue` carries a foreign currency with a rate, which
this increment does not state), a line without its item code
(`einvoice_line_item_code_required`), a tax code with no ETA type where one cannot be implied
(`einvoice_eta_tax_type_required`), an ETA tax type other than T1 (VAT) or T4 (withholding)
(`einvoice_eta_tax_type_unsupported` — the table, stamp, entertainment and other taxes are not
computed here), totals that disagree with the invoice's own header (`einvoice_totals_mismatch`), a
note with no original (`einvoice_credit_reference_required`), an issue date in the future in Cairo
(`einvoice_issue_date_in_future`), and a person receiver at or above 50,000 EGP without a national ID
(`einvoice_buyer_incomplete`). The receiver is a business (`B`) when it is Egyptian with a VAT
number, foreign (`F`) when its country is not Egypt, a person (`P`) otherwise. `dateTimeIssued` is
now when the invoice is dated today in Cairo, and late on its own Cairo day when it is dated earlier.

**The flow (`einvoice-eta.ts`).** Issuing reads the references from the originals' live documents
(each must be `eta` and `valid`, else `einvoice_reference_not_valid`), validates, signs, **verifies
its own signature** over the canonical form, compares the certificate's RIN with the issuer's and the
certificate with the unit's (`einvoice_signature_invalid` otherwise), and stores the document under
the unit's row lock with no chain head (`nextHead` null). Submission records ETA's UUID, long ID and
submission ID (`submitted`); a refresh records `valid`, `rejected` (ETA's `Invalid` and `Rejected`,
with the failing validation steps as messages, and the ADR-0500 notice), or `cancelled`. A retry
after a lost answer **searches ETA by internal ID first** and adopts a submitted or valid document
rather than submitting the invoice a second time. Cancellation calls ETA and records `cancelled`
with the reason; ETA's refusals are `409 einvoice_cancel_refused` carrying ETA's code.

**The signer is a seam.** `EtaSigner` has two implementations: `SoftwareEtaSigner`, a PEM key sealed
in the unit row (`ETA_SIGNING_KEY` at onboarding; tests and a sandbox), and `RemoteEtaSigner`, which
posts the canonical text and its SHA-256 with a bearer token to a signing service and reads back the
signature. **Production needs the second**: ETA's e-seal is a non-exportable key on a USB token or
HSM, so a production deployment runs a small signing service beside the token (ETA's own sample is a
Windows tool over PKCS#11) and gives its URL at onboarding (`ETA_SIGNER_TOKEN` in the environment).

**Statuses and the write guard.** Three statuses join `meta.einvoice_documents`: `submitted`,
`valid` and `cancelled`, with `document_kind` `eta`, `document_type` `debit_note`, and three nullable
columns (`authority_uuid`, `authority_long_id`, `submission_id`, each pattern-checked). The live
index excludes `rejected` **and `cancelled`**, so a cancelled document frees its invoice to be issued
again. `statusAdmitsSending` answers true for `eta` only at `valid`; the guard's messages name ETA,
and an e-invoiced Egyptian invoice's void points at the cancel route.

**Routes.** `POST /v1/einvoicing/invoices/{id}/issue` issues, submits, waits a few seconds for ETA's
validation and sends the invoice when valid (200), or answers 202 with the document still
`pending`/`submitted`; asking again or the scheduled job finishes it. `POST …/cancel` with a reason
first probes that the caller may void the invoice (the void is refused `einvoice_void_refused`,
proving permission), cancels at ETA, then voids the invoice as the caller. The document download
serves ETA's JSON. The scheduled `erp-core-einvoice-submission` job submits pending documents and
refreshes submitted ones.

**Operator CLI.** `operate-server einvoice onboard-eta --tenant … --unit … --environment
sandbox|production --client-id … --certificate-file …` (plus `--signer-url`, `--endpoint`,
`--identity-endpoint` for a non-default ETA). The client secret comes from `ETA_CLIENT_SECRET` and
the key from `ETA_SIGNING_KEY` (or `ETA_SIGNER_TOKEN` with `--signer-url`), never argv (ADR-0301).
It refuses until ETA issues a token with those credentials (`einvoice_credentials_refused`), signs a
probe and verifies it under the given certificate, and checks the certificate's RIN against the
tenant's settings. `sandbox` is ETA's preproduction; `simulation` is refused for Egypt. The
credentials are stored as one JSON object sealed in the unit's existing `production_token_sealed`
column (AAD field `production_token`), so no table gained a column for them.

**Console.** The invoice page's e-invoice panel shows ETA's UUID and long ID, the portal share link
for a valid document, the three new statuses, a JSON download, and Cancel at ETA with a required
reason; Settings gains the Egypt (ETA) issuer fields, saved as the nested `einvoicing.eta` object
(the form used to flatten every `einvoicing` key to a string, which would have written
`"[object Object]"`). English and Arabic catalogs carry every new string, and the refusal catalog
explains the ten new codes in both languages.

## Consequences

- **Positive:** an Egyptian taxpayer can issue, send, credit and cancel invoices the way ETA requires,
  with nothing sent that ETA has not validated, and every authority refusal named.
- **Positive:** the canonical form and the CAdES-BES both reproduce or verify ETA's own published
  samples, so the two byte-level parts are checked against ETA's material rather than against our
  reading of it.
- **Negative:** only T1 and T4 are computed and only EGP is stated; a taxpayer needing table tax,
  stamp duty or a foreign-currency invoice is refused by name.
- **Negative:** a voided invoice's automatic credit note (if a deployment posts one) is not
  e-invoiced by this flow; ETA's cancel is the correction for a document within the window, and a
  credit note issued through the issue route is the correction outside it.
- **Neutral:** six fields join ERP Core (`own` fields 476 → 482, resolved 692 → 698 in the OpenAPI
  count).

## Alternatives considered

- **Chain Egyptian documents like ZATCA's ICV.** ETA keeps no chain, and a chain would make one
  stuck document block every later one for no authority's benefit. Refused; the unit row lock still
  serialises issuing.
- **Treat ETA's acceptance (202) as the send gate.** Acceptance only means the structure parsed;
  `Invalid` arrives later and a sent invoice would then carry no valid e-document. Refused: `valid`
  is the gate.
- **A new column per ETA credential.** The unit row already seals one token; the three ETA secrets
  and the signer reference are one JSON object sealed there.
- **Compute every ETA tax type.** T2..T20 carry their own bases (T2 table tax enters T1's base,
  stamp duties are fixed amounts); doing them by guess would produce documents ETA rejects. Refused
  until a customer needs one.

## Implementation notes

- Unit tests: `packages/einvoicing/src/eta.test.ts` (16: ETA's canonical vector byte for byte, number
  literals, escaping, arrays, ETA's sample signature verifying and failing on tamper, our sign/verify,
  totals, credit-note references, rules, the person threshold); `apps/operate-server/src/einvoice-eta.test.ts`
  (16: mapping and each refusal, issue/sign/verify, valid → sendable, slow validation finished by the
  job, invalid → rejected and re-issued, synchronous rejection, outage drained, a lost answer
  adopted rather than submitted twice, `DuplicateSubmission` within the window, credit-note
  references, cancel and ETA's two refusals, the remote signer and a signer with another taxpayer's
  certificate, the guard messages, and `onboard-eta`'s refusals before connecting).
- `apps/operate-server/src/einvoice-eta-fake.ts` is a local ETA (identity, submissions with signature,
  RIN and rule checks, validation reads, cancel window, referencing notes, search, outages, dropped
  answers, duplicate window) and a signing-service fake, controllable over `/__control`.
- **Verified live** on PostgreSQL 16 in deploy/docker-compose.yml's order (`apply --confirm`,
  `app-role.sql`, `eraser-role.sql`, `document-indexes`), the API running as `crossengin_app`
  (confined on all 123 policied tables) with `--einvoicing`, a tenant created by
  `deploy/onboard-tenant.sh`, against the local fake ETA: 30 of 30 checks — settings accepted and a
  malformed RIN refused; `onboard-eta` refusing a wrong client secret and a key that does not match
  the certificate, then registering the unit; a plain send refused `einvoice_issue_required`; issue →
  valid → sent, with the downloaded JSON's CAdES verifying over its canonical form; a line with no
  item code refused by name; ETA's invalid verdict answered 422 with its messages, the invoice left
  draft, and a re-issue valid; slow validation answering 202 and the job's `submit-pending` recording
  it valid; an outage leaving it pending with `eta_http_503` and the drain submitting it; a credit
  note issued as type `C` referencing the invoice's ETA UUID; cancel refused
  `ActiveReferencingDocuments` while that note was valid, refused without a reason, a direct void
  refused, and cancel-then-void of another invoice; the unit's secrets sealed and the client secret
  absent in clear from the row.
- **Not verified against ETA.** No request reached ETA's preproduction or production, no real e-seal
  token or Egyptian CA certificate was used, and ETA's validator never saw a document built here. The
  canonical form and the signature are checked against ETA's published samples; everything else
  (field rules, rounding tolerances, `references` serialisation inside the canonical form, error
  shapes, the search response) is read from ETA's documentation and exercised against a fake written
  from that reading.

## Open questions

1. **Run the ETA preproduction validator** with real credentials and a test e-seal before the first
   customer; in particular whether ETA accepts our per-line rounding and how it serialises
   `references` in the canonical form (ETA's samples carry none).
2. **The cancellation window** is ETA's to decide and is not modelled locally; the console offers
   Cancel for any valid document and ETA's refusal is shown.
3. **A receiver's rejection** of a valid document (ETA's `Rejected`, within the receiver's window) is
   recorded only if a refresh happens to read it; nothing polls a valid document again.
4. **T2..T20, foreign currency, and the e-receipt** are declined by name.
5. **A production signing service** (PKCS#11 token or HSM) is a deployment component this repository
   does not ship; `RemoteEtaSigner` defines its contract.

## For CLAUDE.md

**An Egyptian invoice is signed, submitted to ETA, and sent only once ETA reports it valid
(ADR-0545).** `EG` is a third jurisdiction on ADR-0530's serving layer, off unless `--einvoicing`.
`@crossengin/einvoicing` gains `eta-json.ts` (a JSON model keeping number literals, and the canonical
serialisation, which reproduces ETA's published sample byte for byte), `eta-document.ts` (the v1.0
document, exact-decimal totals, eleven named rules) and `eta-cades.ts` (CAdES-BES sign and verify,
which verifies ETA's published sample signature — whose certificate names the sample's *receiver*, so
the flow also checks the certificate's RIN against the issuer). `einvoicing.eta` holds the issuer;
ERP Core gains `Account.governorate`, `InvoiceLine.item_code_type`/`item_code`/`unit_type` and
`TaxCode.eta_tax_type`/`eta_tax_subtype`. Mapping refuses by name (EGP only, T1/T4 only, item code
required, totals equal to the header, no future date). There is no chain; documents go `pending` →
`submitted` (ETA's UUID, long ID, submission ID) → `valid` | `rejected` | `cancelled`, the invoice is
sendable only at `valid`, the live index excludes `cancelled`, a retry searches ETA by internal ID
before submitting again, and `POST /v1/einvoicing/invoices/{id}/cancel` (reason required) cancels at
ETA then voids. `operate-server einvoice onboard-eta` takes the client secret from `ETA_CLIENT_SECRET`
and the key from `ETA_SIGNING_KEY` or a signing service (`--signer-url`, `ETA_SIGNER_TOKEN`) — a
production e-seal is on a token, so it needs the service. Verified live as `crossengin_app` against a
local fake ETA (30 of 30); **never against ETA itself**.
