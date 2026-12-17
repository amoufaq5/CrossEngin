# ADR-0543: A UAE invoice goes to the accredited service provider as PINT AE

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0542 (ZATCA, and the shared serving layer and key storage), ADR-0301, ADR-0346, ADR-0500 |

## Context

The UAE introduced e-invoicing through Ministerial Decisions 243 and 244 of 2025 (amended by 66,
168 and 197 of 2026). Read from those decisions and the Ministry of Finance's guidance (the UAE
Electronic Invoicing Guidelines of 25 November 2026, the mandatory field requirements and the
considerations for selecting a service provider, both of 28 October 2026):

- The model is **five-corner Peppol**: the issuer's **Accredited Service Provider (ASP)** validates the
  invoice, delivers it to the buyer's ASP over Peppol, and reports it to the Federal Tax Authority.
  A business appoints exactly one ASP; it does not talk to the FTA itself.
- The document is **PINT AE** (Peppol International, UAE specialisation,
  `urn:peppol:pint:billing-1@ae-1`), a UBL 2.1 invoice or credit note with UAE fields: the TRN-based
  endpoint (scheme 0235), the emirate, the item type (goods or services) with an HS code for goods,
  and a credit note's reference to the invoice it corrects.
- **Dates:** a business with revenue of AED 50 million or more appoints an ASP by 30 October 2026 and
  implements on 1 January 2027; a smaller one by 31 March 2027 and 1 July 2027; government entities
  by 31 March 2027 and 1 October 2027. Transactions inside one VAT group have a 24-month grace from
  1 January 2027.
- **There is no standard API between a business system and its ASP.** Each ASP publishes its own.

## Decision

A UAE workspace's e-invoicing unit is an **ASP connection**, using ADR-0542's tables, route, guard,
job and panel with jurisdiction `AE`:

- `@crossengin/einvoicing` builds the PINT AE invoice and credit note (`buildPintAeDocument`) with
  their computed totals, and checks five structural rules of its own (`validatePintAeDocument`).
- **An `AspTransport` adapter seam**, with `ReferenceAspTransport` as the one implementation: `POST
  {endpoint}/documents` with the XML, `Authorization: Bearer <token>`, `Idempotency-Key` set to the
  document's UUID (so a retry of a document the ASP already took is a duplicate, not a second
  invoice) and `X-Document-Number`; 2xx is accepted, 4xx rejected with the ASP's messages, 5xx or no
  answer leaves the document pending for the job. An ASP that speaks something else needs one class.
- **Order:** a UAE invoice is sent (and posts) first, then handed to the ASP; the document is pending,
  accepted or rejected. A rejection answers 422 with the ASP's messages and `sent: true`, and records
  the ADR-0500 notice; issuing again makes a new document with a new UUID on the same invoice, and a
  correction of substance is a credit note. Only AED is e-invoiced, and a buyer must have a TRN (the
  UAE's first phase is B2B and B2G).
- `operate-server einvoice register-asp` creates the unit with the ASP's endpoint and the token from
  `EINVOICE_ASP_TOKEN`, sealed as ADR-0542 seals ZATCA's keys.

## Alternatives considered

- **Pick one ASP's API.** Pros: a real integration. Cons: 65 ASPs are accredited and a workspace
  chooses its own. Why not: the integration point is the seam; the reference protocol is what the
  fake and the tests speak, and an owner checks it against their ASP.
- **Hand the buyer a PDF and let the ASP render.** Why not: the ASP validates the structured document;
  PINT AE XML is what it takes.
- **Hold a UAE invoice in draft until the ASP accepts.** Why not: the decisions put validation with the
  ASP after issue, not a clearance before it; holding would block sending on an ASP outage.

## Consequences

- **Positive:** a UAE workspace produces PINT AE that passes the official schematron, delivered
  idempotently to an ASP and retried through outages.
- **Negative:** no real ASP has been called; the protocol is ours. B2C, exports through a predefined
  endpoint, margin scheme, free-zone and deemed-supply cases are not built, nor is receiving
  e-invoices from suppliers.

## Verification

- The live-issued UAE invoice and credit note validated with the **official PINT AE schematron**
  (`PINT-UBL-validation-preprocessed` and `PINT-jurisdiction-aligned-rules`, run with Saxon-HE):
  0 failed assertions each.
- Live as `crossengin_app` against the local fake ASP: with the ASP down, the invoice was sent and its
  document pending, and the scheduled job delivered it (attempt 2, one 202); a rejection answered 422
  with the ASP's message and a notice; re-issuing gave a new UUID, accepted; a credit note accepted.
- Unit tests: ASP down → pending → accepted with one delivery; a goods line without an HS code refused.

## Open questions

1. Adapters for the ASPs owners choose, starting with the first one an owner names.
2. Receiving e-invoices (the buyer side, corner 4) into bills.
3. The VAT-group grace period and the excluded transactions of MD 197/2026 are not modelled; an
   intra-group invoice is e-invoiced like any other.
