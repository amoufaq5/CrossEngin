# ADR-0543: A serialised pack is recorded, and reported to the market's track-and-trace authority

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0301 (secrets from the environment), ADR-0335 (tenant context on every write), ADR-0421 (effect stamps), ADR-0422 (one connection inside a write), ADR-0428 (audit before the act), ADR-0440 (per-tenant claim), ADR-0495 (refusal catalog), ADR-0522 (stock-movement trace), ADR-0523 (industry packs per company), ADR-0530 (sealed credentials), ADR-0532 (Arabic), ADR-0533 (pharma distribution) |

## Context

ADR-0533 sells a pharmaceutical distributor only a released batch, to a licensed customer, and records
which batch moved. It declared three jobs — Saudi RSD, UAE Tatmeen, Egyptian EDA reporting — and
**declined all three by name**, for two reasons: no client existed for any of the three systems, and a
`ShipmentLot` carries a batch and not the pack serials every one of them is about. All three are
pack-level schemes: the authority knows each saleable unit by GTIN + serial number (with batch and
expiry), and each wants to be told when a pack is received, shipped, returned or taken out of
circulation.

What the authorities publish, read for this increment:

- **Saudi Arabia (SFDA Drug Track and Trace System, "RSD")** — *DTTS Integration Guide v2.1
  (OPS-G-117)*: SOAP 1.2 web services, authenticated by a username and password per stakeholder; one
  service per act (Accept, Accept Dispatch, Dispatch, Dispatch Cancel, Deactivate with a reason,
  Return, Import, Export); products are identified by GTIN, SN, batch (BN) and expiry (XD); every
  stakeholder has a GLN; the receiver must Accept what was dispatched to it. The WSDLs and schemas are
  issued **only to registered stakeholders** — the guide does not contain them.
- **Egypt (EDA)** — *XML Commissioning, Packing, and Shipping in Masar B2B EPCIS Events*
  (EDREX:NP.CIP.011/2026, v1, 07/2026): EPCIS **1.2** XML (`urn:epcglobal:epcis:xsd:1`) with a
  Standard Business Document Header (HeaderVersion 1.3, Sender/Receiver GLN with `Authority="GS1"`, a
  32–40 character `InstanceIdentifier` the EDA uses for idempotency); SGTIN EPCs and SGLN read points;
  shipping is `OBSERVE` / `shipping` / `in_transit` with `owning_party` source and destination lists;
  receiving is `OBSERVE` / `receiving` / `active`. The dashboard upload is `POST` with
  `Authorization: Bearer <jwt>` and `Content-Type: application/xml`, answered `202 {messageId,
  status: "RECEIVED"}`; the B2B gateway takes the same XML wrapped in SOAP 1.2 at an address the
  document does not give. Decommissioning is not in that document.
- **UAE (Tatmeen)** — **no public specification.** Integrators (TraceLink, Movilitas, Honeywell,
  LSpedia) describe EPCIS events submitted with an API key plus a user ID and password issued in
  Tatmeen, reporting packing, shipping and receiving, with the receiver's GLN referring to Tatmeen.

Two facts constrain the design. A per-company pack gets **no manifest jobs** (ADR-0523's open
question 1), so reporting cannot be a pack job. And an event owed to an authority must not be lost
when the document that caused it commits — which an after-commit enqueue cannot promise.

## Decision

### Pack-level serialisation in the pharma pack

Three companion entities in a new module (`serialisation.ts`, so other increments editing
`entities.ts` do not conflict):

- **`PackSerial`** — product, serial number (unique per product), batch, the receipt / shipment /
  return line it is on, and its **status** (`expected`, `in_stock`, `picked`, `shipped`, `returned`,
  `decommissioned`), warehouse, customer, decommission reason (`destroyed`, `sample`, `issued`,
  `recalled`, `returned_to_supplier`) and last event. Status and the four facts beside it are
  **effect stamps** (ADR-0421): a client cannot write them (`field_server_owned`); the server moves
  them.
- **`TrackTraceLocation`** — a warehouse's GLN, its GS1 company-prefix length and its **market**
  (which decides the authority).
- **`TrackTraceParty`** — a customer's or supplier's GLN (exactly one of the two).

`PharmaProduct` gains `gs1_company_prefix_length` (an SGTIN cannot be written without it — the GTIN
does not say where the prefix ends) and `ProductRegistration` gains `serialisation_required`.

The rules are guards in `operate-runtime/src/pharma-serialisation.ts`, wired when the manifest has
the three entities:

- A registration in a market that mandates serialisation requires the product tracked by serial and
  its prefix length on record (`pharma_serialisation_tracking_required`).
- A pack is **first recorded on a draft receipt line** (`pharma_serial_receipt_required`), for that
  line's batch (`pharma_serial_lot_mismatch`), no more than the line's quantity
  (`pharma_serials_exceed_allocation`), with a GS1 AI 21 serial (`pharma_serial_malformed`), once per
  product (`pharma_serial_already_registered`). Its identity never changes
  (`pharma_serial_identity_fixed`).
- **Picking** links an `in_stock` pack in the shipment's warehouse to a shipment line
  (`pharma_serial_not_available` otherwise); a **customer return** links only a pack shipped to that
  customer from that batch (`pharma_serial_return_mismatch`).
- Posting a goods receipt, shipping a shipment or deciding a return of a **serial-tracked** product
  needs **every** pack scanned: count equals quantity (`pharma_serials_not_captured`). A posted,
  shipped or decided document's packs cannot change (`pharma_serial_document_locked`), and a line
  with packs cannot change its batch or quantity (`pharma_serials_attached`).
- A mandated product's movement needs the warehouse's GLN (`pharma_trace_location_required`) and a
  transfer needs the partner's (`pharma_trace_party_required`), so a report is never owed and
  unwritable. A GLN's check digit is checked (`pharma_gln_invalid`).
- Direct stock movements carry serials too (ADR-0522's `serial_numbers`): a receipt creates
  `in_stock` packs, a destruction / sample / issue decommissions only an `in_stock` pack in that
  warehouse, a transfer moves it, a customer return takes back a shipped one; other movement types
  refuse serials (`pharma_serial_movement_unsupported`).

**Scan-driven capture** uses the existing `POST /v1/pharma/scan` (ADR-0533): its answer gains
`pack: {id, status, pharmaLotId, warehouseId} | null`, so a scanner reads the DataMatrix, sees whether
that pack is known and where, and then records or picks it.

### An outbox written in the document's own transaction

The runtime exports `pharmaSupplyChainEvents(input)`: after the runtime's own effects, it derives the
events a write owes — **receive** (goods receipt posted; a receipt movement), **dispatch** (shipment
shipped), **return_receive** and then **decommission** or **return_dispatch** (a return decided),
**decommission** (recall initiated; destruction, sample, issue) — each with its packs, its location
GLN and market, its partner's GLN, and a **dedupe key** naming the document and the act.

`operate-server`'s write effect (`track-trace-effect.ts`) turns those into rows of
**`meta.track_trace_events`** for each authority this tenant is connected to, on the **ambient
transaction** — the entity write's own connection — so the document and its report commit or roll
back together (verified live: with `INSERT` revoked, posting a receipt answered 500 and the receipt
stayed draft with its packs `expected`). A failure to queue therefore **fails the write**: a shipment
committed without its report would owe the authority an event nothing remembers. A replayed write is
absorbed by `UNIQUE (tenant_id, authority, dedupe_key)`.

The effect is **manifest-scoped**: `manifestScopedEffect(build)` in the runtime lets an
`additionalWriteEffects` entry be resolved per manifest by `compileOperateServer`, because the same
list reaches the boot gateway and every tenant's own, and on `--store pg-columns` reading an entity a
manifest lacks throws. A gateway for ERP Core alone gets no effect at all.

The payload is **built when the event is queued** and never rewritten; a retry resends it:

| Authority | Market | Payload | Transport |
|---|---|---|---|
| EDA | EG | EPCIS 1.2 XML + SBDH, per EDREX:NP.CIP.011/2026 | `POST` to the endpoint, `Authorization: Bearer`, `application/xml`; `202 {messageId}` |
| Tatmeen | AE | EPCIS 2.0 JSON-LD (GS1 standard) | `POST` to the endpoint, `x-api-key` + optional basic credentials, `application/ld+json`; `202` + `Location` |
| RSD | SA | one service operation per act (GTIN/SN/BN/XD, FROMGLN/TOGLN, reason) | SOAP 1.2 to `<endpoint>/<Service>` with a WS-Security `UsernameToken`; a `Sender` fault is a rejection |

An event that cannot be encoded (a missing GLN or prefix length that the guards did not catch) is
queued **`rejected`** with `payload_unencodable` and the event itself as payload, so a person sees it;
it is never sent and cannot be queued again.

### The drain

`--track-trace` builds a `TrackTraceDrainScheduler` in the process (every `--track-trace-drain-ms`,
default 60 s, one pass at a time). It enumerates `meta.tenants` (no RLS) and, per tenant under that
tenant's context, **claims** due rows with a fresh claim token and a lease
(`FOR UPDATE SKIP LOCKED`), submits each, and records the answer only under that token — so two
replicas submit each event once and a drainer whose lease lapsed cannot overwrite another's answer.
Outcomes: `accepted` (with the authority's reference), `rejected` (the authority refused the content;
its messages are kept), or a retry at 1 min, doubling, capped at 6 h; after **8** attempts the event
is `dead` with `retries_exhausted`. Nothing on the authority's account throws: an unreachable
authority, a disabled connection or credentials that do not open are outcomes on the row.

### Connections and credentials

**`meta.track_trace_connections`**: one row per tenant and authority — environment, endpoint (https,
or http to loopback), the **sender GLN** the authority registered the distributor under, status, and
**sealed credentials**: AES-256-GCM under HKDF(`TRACK_TRACE_SECRET`, salt = tenant,
info = `crossengin.track-trace-sealing.v1`) with the tenant and authority as associated data —
ADR-0530's construction. `operate-server track-trace connect|disable|status|drain` is the operator's
surface; **every credential comes from the environment** (`TRACK_TRACE_USERNAME`,
`TRACK_TRACE_PASSWORD`, `TRACK_TRACE_TOKEN`, `TRACK_TRACE_API_KEY`, sealed by `TRACK_TRACE_SECRET`),
never argv. `--track-trace` refuses to build without the secret and under `--store memory`.

### The console

`GET /v1/pharma/track-trace` (per authority: connection, whether its format comes from a published
specification, counts by status), `GET …/events` (filtered by status or authority; 400
`track_trace_filter_invalid` otherwise), `GET …/events/{id}` (with the payload), and
`POST …/events/{id}/requeue` (a rejected or dead event only; 409 otherwise; needs a person; recorded
in the tenant's audit scope before it lands, 503 if it cannot be). Gated by `--track-trace-role`
(default `qualified_person`, `regulatory_affairs`, `erp_admin`; tenant-scoped, so not a platform
authority). The page `/pharma/track-trace`, in English and Arabic, opens on what **needs attention**,
shows each authority's messages, offers *Send again*, and says on the page that none of the
connections has been tested against the authority. The sidebar offers it when the workspace records
pack serials. Every new refusal code has an entry in both refusal catalogs.

## Alternatives considered

- **A manifest job per authority** (what ADR-0533 declared). Refused: a pack sold per company gets no
  jobs (ADR-0523), and a job enqueued after commit can be lost between the commit and the enqueue. The
  three declarations stay declined, now naming `--track-trace` as what serves them.
- **Building the payload at send time.** Refused: the packs, the GLNs and the partner can change after
  the event; the authority must be told what was true when it happened, and a retry must send the same
  message.
- **EPCIS 2.0 JSON-LD for all three.** Refused for the EDA, whose published format is EPCIS 1.2 XML,
  and for RSD, which is not EPCIS. Used for Tatmeen only because nothing better is published.
- **Serials in a JSON array on the shipment line.** Refused: a pack's state across documents (received
  here, shipped there, returned, destroyed) is what refuses shipping a pack twice, and that needs a row
  per pack.

## Consequences

- A serial-tracked product's receipt, shipment and return now **require every pack scanned**. Lot- or
  batch-tracked products are unaffected; a market's registration decides whether serial tracking is
  mandatory.
- The outbox is a regulatory record of what was owed and what the authority said; it is the tenant's
  own data and is erased with the tenant (the authority keeps the official copy). The erasure census
  moves from 105 to 107 examined tables.
- Tests: pack 16, runtime 2,275 (pharma-serialisation 14), operate-server 7,731 plus the new
  track-trace files, workspace rules 837, kernel 1,006, kernel-pg 945, tenant-lifecycle-pg 599,
  operate-web 3,329; `next build` green.

### Verified live

On PostgreSQL 16, in `deploy/docker-compose.yml`'s order (extensions, `crossengin apply`, `app-role`,
`document-indexes --pack erp-pharma`), the API as **`crossengin_app`** (`NOSUPERUSER NOBYPASSRLS`)
on `--store pg --pack erp-pharma --track-trace`, against **local fake authorities** that check the
credential each transport presents and answer in the shape it reads:

- connected all three authorities through the CLI with credentials in the environment; a missing token
  exits 2; the stored credentials do not contain the plaintext;
- three serialised receipts (SA, AE, EG), a two-pack shipment from Riyadh and a destruction in Cairo
  queued nine events across runs and were **accepted** by RSD, Tatmeen and EDA with their references;
  the EDA and RSD bodies parsed as well-formed XML and the Tatmeen body as an EPCIS 2.0 document;
- refusals on the way: a bad GLN check digit, posting and shipping with a pack unscanned, picking a pack
  from another warehouse, a server-owned status, destroying a pack twice; a scan of a shipped pack
  answered `status: shipped`;
- with the EDA in reject mode the two EDA events were `rejected` with its message; with Tatmeen
  unavailable the event waited with backoff, and (attempts advanced by hand) went `dead` with
  `retries_exhausted`;
- the console API: a `warehouse_clerk` got 403; another tenant's key saw no events and could not
  requeue this tenant's; requeueing an accepted event was 409; requeueing the rejected and dead events
  (fakes back to accept) took them to `accepted`, each with a `pharma.track_trace.requeued` audit row
  naming the person;
- with `INSERT` on the outbox revoked, posting a receipt answered 500 `write_failed` (the cause logged
  as `42501` under the request id), the receipt stayed draft and no pack moved.

Not verified: `--store pg-columns`; the console page in a browser (it builds and its tests pass);
**any real authority**.

## Open questions

1. **No transport is verified against its authority.** The EDA transport follows the EDA's published
   dashboard upload; its B2B SOAP gateway, the EDA's decommissioning event shape and the receiving
   event's required fields beyond the document are not confirmed. The RSD request elements follow the
   guide's vocabulary, not the WSDL (registered stakeholders only), and RSD's two-way acceptance (a
   receiver accepting a dispatch) is modelled as an `Accept` on receipt only. Tatmeen has no public
   specification at all. Each needs the authority's test environment before production use.
2. **Commissioning and aggregation** (packing packs into cases and pallets, SSCC) are not reported: a
   distributor receives packs already commissioned by the manufacturer, and aggregation is not modelled.
3. **RSD dispatch cancel and deactivation cancel** are not produced: a shipped shipment and a decided
   destruction cannot be undone here.
4. **Per-company packs get the effect only on their own gateway**, which `TenantGatewayCache` builds;
   the drain covers every tenant regardless. A tenant whose pack lapses keeps its outbox.
5. **The prefix length is typed in**, not looked up in GS1's registry.
6. **A sample or issue movement reports `decommission`**; whether each authority wants a distinct
   event for a free sample is not established.

## For CLAUDE.md

**Serialised packs are recorded and reported to the market's track-and-trace authority (ADR-0543).**
`pack-erp-pharma` gains `PackSerial` (a row per pack: product, serial, batch, the receipt / shipment /
return line it is on, and a server-stamped status `expected → in_stock → picked → shipped →
returned / decommissioned`), `TrackTraceLocation` (a warehouse's GLN, prefix length and market) and
`TrackTraceParty` (a customer's or supplier's GLN); `PharmaProduct.gs1_company_prefix_length` and
`ProductRegistration.serialisation_required` are new. The guards (`operate-runtime/src/pharma-serialisation.ts`)
refuse posting, shipping or deciding a return of a serial-tracked product until every pack is
scanned, shipping a pack that is not in stock there, and moving a mandated product without the GLNs a
report needs; `POST /v1/pharma/scan` now answers the pack's status. `pharmaSupplyChainEvents` derives
receive / dispatch / return / decommission events after the runtime's effects, and under
`--track-trace` (off by default; `--store pg|pg-columns`; `TRACK_TRACE_SECRET` required) a
**manifest-scoped** write effect (`manifestScopedEffect`, resolved per manifest by
`compileOperateServer`) queues them into `meta.track_trace_events` **in the document's own
transaction** — a failed queue fails the write — for each authority the tenant is connected to
(`meta.track_trace_connections`, credentials sealed like ADR-0530, set by
`operate-server track-trace connect` from environment variables only). A per-process drain claims
rows per tenant with a claim token and `SKIP LOCKED`, sends the payload built at queue time (EDA:
EPCIS 1.2 XML + SBDH, bearer; Tatmeen: EPCIS 2.0 JSON-LD, API key; RSD: SOAP 1.2 with a UsernameToken),
retries at 1 min doubling to 6 h, and marks an event `dead` after 8 attempts. **None of the three
transports has been verified against the real authority** — only the EDA's format is published; RSD's
WSDL is for registered stakeholders and Tatmeen publishes nothing. `/pharma/track-trace` (English and
Arabic, `--track-trace-role`) shows what needs attention, the authority's messages, and *Send again*
(audited first). `meta.tenants.id` is referenced by 109 columns and the erasure examines 107 tables.
