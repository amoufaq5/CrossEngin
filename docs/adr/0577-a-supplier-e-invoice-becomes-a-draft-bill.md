# ADR-0577: A supplier's e-invoice becomes a draft bill

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0498, ADR-0511, ADR-0528, ADR-0530, ADR-0531, ADR-0538, ADR-0545, ADR-0550, ADR-0556 |

## Context

ADR-0530, ADR-0531 and ADR-0545 made this platform **issue** Saudi (ZATCA), UAE (PINT AE) and Egyptian
(ETA) e-invoices. A company in those markets also **receives** them: its suppliers send a signed XML
(ZATCA, PINT AE) or JSON (ETA) document, and somebody types it into a bill. ADR-0498's bill reader
helps with a photo of a paper bill through a model, which is the wrong tool for a structured, signed
file: the figures are already machine-readable, and a model's reading is a guess where the file is a
fact.

Three things made it more than parsing. The file is untrusted input on an authenticated request path,
and XML is the classic carrier of external-entity and expansion attacks. The file is a **tax record of
the buyer's own** — the evidence for the input VAT the buyer reclaims — so whether to keep it is a
retention question, the mirror of ADR-0538's decision for issued documents. And a ZATCA document
carries its own proof (an invoice hash, a signature, a QR code) that can be checked offline, which a
reader should report rather than ignore.

## Decision

**A received e-invoice is read, checked and proposed; the person submits it, and only then is a draft
bill recorded, under their own name, with the original kept beside it.**

- **Reading** (`packages/einvoicing/src/received.ts`, `readReceivedEinvoice`, never throws). The format
  is identified from the content, never from a file name: a UBL 2.1 `Invoice` or `CreditNote` whose
  `CustomizationID` is PINT AE's is `pint_ae`; one with ZATCA's `reporting:1.0` profile or a
  seven-digit transaction code is `zatca`; a JSON object is `eta`. It extracts the supplier and buyer
  (tax number, name, country), the document number and UUID, issue and due dates, currency, lines
  (description, quantity, unit price, net amount, tax category and rate, buyer's and standard item
  identifiers) and totals, and for a credit or debit note the referenced invoice. A document missing
  something a bill needs is `received_einvoice_incomplete`, naming what.
- **Parsing is strict.** A `<!DOCTYPE` or `<!ENTITY` anywhere is refused before parsing. The parser is
  einvoicing's own (`parseXml`), which refuses DTDs, CDATA and processing instructions and decodes only
  the five predefined entities and numeric references, so no entity can be declared or resolved and no
  external resource is ever fetched. Comments are stripped by a scanner that knows when it is inside a
  tag and inside a quoted value (`stripXmlComments`), so the text removed is exactly what a
  canonicaliser drops. The input is bounded three ways before any tree is built: 2 MB, and at most
  40,000 elements, 40,000 attributes and 40,000 entity references — measured, a flat 2 MB file of tiny
  elements took 4.4 s of the server's single thread to refuse before the element bound, and 0.09 s
  after. Lines are capped at 500. Deep nesting and impossible character references surface as a
  `RangeError` the reader catches and names.
- **Checks** are reported on the proposal, each `passed` / `failed` / `absent` / `not_applicable` /
  `not_checked`, and each **blocking** or not:
  - *totals* (blocking): BR-CO-10/13/14/15/16 on UBL — lines sum to the line total, line total less
    allowances plus charges is the tax-exclusive amount, plus tax is the tax-inclusive amount, less
    prepaid plus rounding is payable — compared after rounding to the currency's minor unit (ADR-0528),
    because the official PINT AE example itself carries a VAT subtotal of 532.1645 against a total of
    532.16. On ETA the document's own sums at its five places.
  - *line amounts* (reported only): quantity × price against each line's net amount.
  - *invoice hash* (ZATCA, blocking): recomputed over the canonical document with einvoicing's own
    `zatcaInvoiceHash`, compared with the digest the stamp signed. A document changed after signing
    fails here.
  - *signature* (ZATCA and ETA, blocking): the stamp's signature verified under the certificate the
    document carries (`verifyInvoiceHashSignature`, `verifyEtaCades`).
  - *QR code* (ZATCA, blocking): tags 1, 2, 4, 5, 6 and 7 against the document's own seller name, VAT
    number, totals, hash and signature.
  - *signer* (ZATCA blocking, ETA reported): the certificate names the supplier's tax number. On ETA it
    is reported only, because ETA's own published sample is signed under the receiver's certificate.
  A blocking failure refuses the document (`received_einvoice_integrity_failed`, carrying the checks).
  A signature that does not verify is never silently accepted.
- **The buyer must be this company.** The document's buyer tax number, normalised to its digits, must
  equal this workspace's `einvoicing.vatNumber` (for ETA, `einvoicing.eta.registrationNumber`);
  otherwise `received_einvoice_buyer_mismatch` (422), and with no number set,
  `received_einvoice_buyer_unknown` (409).
- **A duplicate is refused by name.** The same supplier's same document — format, supplier tax number,
  document type and number — already recorded is `received_einvoice_duplicate` (409), naming the bill it
  became, at reading and again at submission, and a unique index refuses a concurrent pair.
- **The proposal** (`POST /v1/einvoicing/received/read`, mounted by `compileOperateServer` under the
  read handler's own grant: Bill `create`) fixes the bill's dates, currency and figures and each line's
  description, quantity, price and amount from the document; matches the vendor by tax number (then by
  name), each line's item by the buyer's item id (SKU) or standard id (barcode), and each line's tax code
  by rate and category among active purchase-side codes — a match only when exactly one record fits;
  names what is still required, what the caller may not set, and any amount finer than the currency's
  minor unit; and writes nothing. A missing vendor is proposed as `new` (with the supplier's name and tax
  number) and is not created: the person adds it.
- **Submission** (`POST /v1/einvoicing/received/bills`) reads and checks the file **again** — the
  proposal is not trusted — and takes only the person's choices: the vendor, a due date when the
  document states none, a purchase order, and each line's item and tax code. The figures cannot be
  edited (any other key is `received_einvoice_request_invalid`). The bill and its lines are created
  through the gateway's own `bill.create` and `billLine.create` handlers **as the caller**, inside one
  unit of work (ADR-0511), and the original is inserted in the same transaction, so a refused line or a
  racing duplicate leaves nothing.
- **Credit notes are refused** (`received_einvoice_credit_note_unsupported`): a bill holds no negative
  amounts and this ERP has no supplier credit-note document. A debit note becomes an ordinary draft bill,
  and the proposal names the invoice it adjusts and whether a bill for it was already recorded.
- **The original is kept** in `meta.received_einvoices` (one row per supplier document: identity,
  checks, sha-256, the file's exact text, the bill it became, who recorded it, when), and served
  byte for byte to whoever may read that bill (`GET /v1/einvoicing/received/{receivedId}/original`,
  `content-disposition: attachment`, `nosniff`) and summarised at
  `GET /v1/einvoicing/received/bills/{billId}`.
- **Retention**: the table is in `STATUTORY_RETENTION_TABLES` with a per-row obligation by
  `document_format` — `zatca` under `ksa_vat_einvoices_6y`, `pint_ae` under `uae_tax_records_5y`, `eta`
  under `egy_tax_records_5y` — so an Article 17 erasure keeps it and names the obligation (ADR-0538's
  rule), and it carries the restrictive `DELETE` fence.
- **Console**: the bills list gains **Receive an e-invoice** (upload, the document and its checks, the
  vendor and line choices, submit) and a bill recorded this way shows where it came from, its checks and
  a download of the original. English and Arabic.

### UAE B2C: not specified, so not built

PINT AE 1.0.4 defines two profiles, `trn-invoice` and `trn-creditnote` (types 380/480 and 381/81), both
between registered taxpayers. Ministerial Decision No. 244 of 2025, clause 2, says business-to-consumer
transactions "shall not be subject to the Electronic Invoicing System … until such time determined by a
decision issued by the Minister", and the UAE E-Invoicing Guidelines §6.2 say there is "no obligation
for the supplier or the agent to issue an Electronic Invoice in relation to a supply that is made to a
consumer". There is no B2C or simplified PINT AE profile to issue, so nothing was added; it is recorded
here and left until the Ministry specifies one.

## Alternatives considered

- **Read the file through the model, as ADR-0498 reads a photo.**
  - **Pros:** one path for every supplier document.
  - **Cons:** a guess where the file is a fact; the figures could come back wrong in a signed document.
  - **Why not:** the structure is already there and the proof can be checked; a model adds cost and
    error and checks nothing.
- **Keep only what the bill records, and discard the file.**
  - **Pros:** no new table, nothing to retain.
  - **Cons:** the buyer loses the only evidence for the input VAT it reclaims; an inspector asks for the
    supplier's e-invoice, not the buyer's transcription of it.
  - **Why not:** ADR-0538 kept issued documents for the same reason, and a received one is the other
    half of the same transaction.
- **Store the file as an object under the bill (ADR-0487).**
  - **Pros:** no XML in the database.
  - **Cons:** object storage is optional and off on the shipped compose; the retention fence and the
    erasure's statutory naming are table-level mechanisms this repo already has.
  - **Why not:** an e-invoice is a few kilobytes and needs the per-row retention rule, which only the
    table has.
- **Let the person edit the figures before submitting.**
  - **Pros:** fixes a supplier's mistake in place.
  - **Cons:** the bill would no longer match the signed document it claims to be.
  - **Why not:** a wrong document is refused or corrected by the supplier; the bill states what the
    supplier issued.
- **Create the vendor automatically when none matches.**
  - **Pros:** one click fewer.
  - **Cons:** a vendor carries payment terms, a currency and a classified tax id; creating one from an
    uploaded file decides those for the person.
  - **Why not:** the proposal says `new` and names the supplier; the person adds the vendor.
- **Check the vendor's stored tax id against the document's at submission.**
  - **Cons:** `Vendor.tax_id` is classified; refusing or accepting by it tells a caller something about a
    field they may not read.
  - **Why not:** the match is offered on the proposal to a caller who can read vendors; the person
    chooses.

## Consequences

- **Positive:** a signed supplier e-invoice becomes a draft bill in two steps with its figures exactly as
  issued, its proof checked and reported, a duplicate refused, the wrong buyer refused, and the original
  kept for as long as the law requires.
- **Negative:** a credit note is still entered by hand; ETA documents whose amounts carry more places
  than EGP's two are refused at submission (named on the proposal) rather than rounded; one more
  retained table.
- **Neutral:** whoever may read a bill may read the original e-invoice behind it, including the
  supplier's tax number, which the bill's vendor already carries for anyone allowed to read it.
- **Reversibility:** the routes are behind `--einvoicing`; the table is additive.

## Implementation notes

- **Package**: `packages/einvoicing/src/received.ts` (pure); fixture
  `received-fixtures/pint-ae-standard-tax-invoice.xml` (the official PINT AE 1.0.4 example).
  `xml.ts`'s parser now refuses an end tag with no closing bracket (it could read past the end).
- **Runtime**: `packages/operate-runtime/src/received-einvoice.ts` (the read route, the shared
  refusals, buyer and duplicate checks, the matching); `bill-extraction.ts`' vendor match and field
  proposer are exported and shared. `@crossengin/operate-runtime` now depends on
  `@crossengin/einvoicing`.
- **Server**: `received-einvoice-store.ts` (`PostgresReceivedEinvoiceStore`),
  `received-einvoice-routes.ts` (submission, the bill's record, the original), mounted from
  `einvoice-routes.ts` / `einvoice-wiring.ts` under `--einvoicing`; `server.ts` hands the duplicate
  lookup to the read route.
- **Catalog**: `meta.received_einvoices` (162 tables). An upgraded database needs `crossengin apply`
  once (a new table, its index and policies), and the eraser role's grants re-run.
- **Refusal codes** (both catalogs and the server): `received_einvoice_request_invalid`, `_unreadable`,
  `_too_large`, `_format_unknown`, `_incomplete`, `_too_many_lines`, `_buyer_unknown`,
  `_buyer_mismatch`, `_integrity_failed`, `_credit_note_unsupported`, `_duplicate`, `_not_found`,
  `_unavailable`.
- **Verified live** on PostgreSQL 16 as the confined `crossengin_app` (no superuser, no BYPASSRLS, no
  DELETE on the fenced table), with the shipped compose command plus `--einvoicing`, after
  `crossengin apply` (1,064 statements), `app-role.sql`, `column-schema`, `eraser-role.sql` and
  `document-indexes`: a supplier company onboarded a ZATCA unit against the local fake ZATCA and issued
  an invoice through the issue route; the buyer uploaded the cleared XML and every check passed (totals,
  line amounts, invoice hash, signature, QR code, signer), the vendor matched by tax number and the line's
  tax code by rate and category, and submission recorded a draft bill and its line with `created_by` the
  person, and the original byte for byte. A PINT AE and a signed ETA document built with the repo's own
  builders went the same way. A duplicate was refused at reading and submission; a document changed after
  signing was refused with the hash and line-amount checks failed; a wrong buyer, a DTD with an external
  entity, and an edited figure in the submission were refused; an ETA document with three-place EGP
  amounts was named on the proposal and refused by the bill. Each kept original shares its `xmin` with
  its bill and lines, so the three were written in one transaction. In the console (Arabic), a second
  ZATCA invoice issued by the supplier was uploaded on the bills page, its six checks shown as passed,
  the vendor and tax code pre-selected and submit held until the missing due date was given; the draft
  bill then showed where it came from and a download of the original. Not verified: ZATCA's or ETA's
  own validators, and a real supplier's document.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The ZATCA certificate chain is not verified (the fake CA's certificates pass here); should received documents be checked against ZATCA's published CAs? | CrossEngin engineering | 2027-03-31 |
| PINT AE documents carry no in-document signature (the ASP network authenticates them); should the receiving ASP's envelope be checked when one is wired? | CrossEngin engineering | 2027-03-31 |
| A supplier credit note is refused; is a supplier credit document (negative bill) wanted? | Product | 2027-03-31 |
| PDF/A-3 with an embedded XML (common for ZATCA) is not read. | CrossEngin engineering | 2027-03-31 |
| ETA documents with amounts finer than EGP's two places are refused; should the bill take five places for EGP received documents? | Finance | 2027-03-31 |
| Received documents arriving by an ASP or email inbox, not by upload. | Product | 2027-06-30 |

## References

- ZATCA E-Invoicing Detailed Technical Guidelines; ZATCA XML Implementation Standard.
- PINT AE 1.0.4 (OpenPeppol), profiles `trn-invoice` and `trn-creditnote`.
- UAE Ministerial Decision No. 244 of 2025; UAE E-Invoicing Guidelines §6.2.
- ETA e-invoicing SDK, document v1.0.
- ADR-0498 (bill extraction), ADR-0511 (unit of work), ADR-0528 (minor units), ADR-0530/0531/0545
  (issuing), ADR-0538 (retention of issued documents).
