import { createHash } from "node:crypto";

import {
  aggregationPackKey,
  type SupplyChainAggregation,
  type SupplyChainEvent,
  type SupplyChainPack,
} from "@crossengin/operate-runtime";

import type { TrackTraceAuthority, TrackTraceEventKind } from "./track-trace-model.js";

/**
 * The messages a distributor's supply-chain events become (ADR-0543), built once, when the event is
 * queued, and stored as the payload a retry resends. Pure: no clock, no I/O, no credential — the
 * transport adds the credentials and any SOAP wrapper at send time, so nothing secret is stored with
 * a payload.
 *
 * Three shapes, one per scheme, because the schemes do not share one:
 *
 * - **Egypt (EDA)** — EPCIS **1.2 XML** with a Standard Business Document Header, per the EDA's
 *   published *XML Commissioning, Packing, and Shipping in Masar B2B EPCIS Events*
 *   (EDREX:NP.CIP.011/2026): SGTIN EPCs, SGLN read points, an SBDH whose 32–40 character
 *   `InstanceIdentifier` is the idempotency key, `shipping` with `owning_party` source and destination
 *   lists, `receiving` with `active`. The B2B gateway takes it SOAP-1.2-wrapped; the transport wraps.
 * - **UAE (Tatmeen)** — Tatmeen's message specification is not public. Vendors integrating with it
 *   describe EPCIS events over an API with an API key and a user and password, so the reference
 *   payload is **EPCIS 2.0 JSON-LD**, the GS1 standard's current serialisation, for the EPCIS 2.0
 *   REST capture interface. Unverified against Tatmeen.
 * - **Saudi Arabia (RSD)** — SFDA's Drug Track and Trace System is SOAP 1.2 web services
 *   authenticated by username and password, one service per act (Accept, Dispatch, Return,
 *   Deactivation), GTIN + SN (+ BN + XD) based, per the published integration guide (DTTS v2.1). The
 *   WSDLs are issued only to registered stakeholders, so the element names here are a **reference
 *   shape**, unverified against RSD.
 *
 * Cases and pallets (SSCC) are reported as EPCIS `AggregationEvent`s, for the EDA and for Tatmeen
 * ({@link AGGREGATION_CBV_FOR_KIND}, ADR-0549 and ADR-0555):
 *
 * - closing a unit is a document holding one `AggregationEvent` (ADD, `packing`) and nothing else, and
 *   reopening it one `AggregationEvent` (DELETE, `unpacking`) naming what it held — the packing and the
 *   unpacking, reported once, when they happen;
 * - a goods receipt's receiving document carries the supplier's units it received as `AggregationEvent`s
 *   with action **OBSERVE** (`receiving`) ahead of the receiving `ObjectEvent`: the distributor saw the
 *   hierarchy at its dock and did not make it, which is what OBSERVE says and ADD would not;
 * - a dispatch carries ADD `packing` events only for units loaded while still open (ADR-0549's, before
 *   closing a unit existed), whose packing was never reported; a closed unit's was.
 *
 * Every receiving and shipping `ObjectEvent` still lists each pack's SGTIN, so a receiver that reads no
 * aggregation reads the same packs. RSD is told none of it: the services its guide names (Accept,
 * Dispatch, Return, Deactivate, Import, Export, as read for ADR-0543) carry packs and no SSCC, so its
 * reports stay lists of packs and packing owes it nothing (`AUTHORITY_REPORTS_KIND`).
 */

// ── GS1 EPC URNs (Tag Data Standard) ───────────────────────────────────────────────────────────

/**
 * The characters GS1 AI 21 admits that an EPC pure-identity URI must percent-encode (TDS, "URI form
 * of GS1 element strings"): `"` `%` `&` `/` `<` `>` `?`.
 */
const EPC_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '"': "%22",
  "%": "%25",
  "&": "%26",
  "/": "%2F",
  "<": "%3C",
  ">": "%3E",
  "?": "%3F",
});

export function epcEscape(value: string): string {
  return value.replace(/["%&/<>?]/g, (c) => EPC_ESCAPES[c] ?? c);
}

export class EpcUnencodable extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "EpcUnencodable";
  }
}

/**
 * `urn:epc:id:sgtin:<company prefix>.<indicator><item reference>.<serial>`: the GTIN-14's first digit
 * (the indicator) moves in front of the item reference and its check digit is dropped. The split
 * needs the company prefix's length, which the GTIN does not carry.
 */
export function sgtinUrn(gtin14: string, companyPrefixLength: number, serial: string): string {
  if (!/^\d{14}$/.test(gtin14)) throw new EpcUnencodable("a GTIN-14 is 14 digits");
  if (
    !Number.isInteger(companyPrefixLength) ||
    companyPrefixLength < 6 ||
    companyPrefixLength > 12
  ) {
    throw new EpcUnencodable("a GS1 company prefix is 6 to 12 digits");
  }
  const indicator = gtin14.slice(0, 1);
  const prefix = gtin14.slice(1, 1 + companyPrefixLength);
  const itemRef = gtin14.slice(1 + companyPrefixLength, 13);
  return `urn:epc:id:sgtin:${prefix}.${indicator}${itemRef}.${epcEscape(serial)}`;
}

/** `urn:epc:id:sgln:<company prefix>.<location reference>.0` for a 13-digit GLN with no extension. */
export function sglnUrn(gln13: string, companyPrefixLength: number): string {
  if (!/^\d{13}$/.test(gln13)) throw new EpcUnencodable("a GLN is 13 digits");
  if (
    !Number.isInteger(companyPrefixLength) ||
    companyPrefixLength < 6 ||
    companyPrefixLength > 12
  ) {
    throw new EpcUnencodable("a GS1 company prefix is 6 to 12 digits");
  }
  return `urn:epc:id:sgln:${gln13.slice(0, companyPrefixLength)}.${gln13.slice(companyPrefixLength, 12)}.0`;
}

/**
 * `urn:epc:id:sscc:<company prefix>.<extension digit><serial reference>`: the SSCC's first digit (the
 * extension) moves in front of the serial reference, and its check digit is dropped.
 */
export function ssccUrn(sscc18: string, companyPrefixLength: number): string {
  if (!/^\d{18}$/.test(sscc18)) throw new EpcUnencodable("an SSCC is 18 digits");
  if (
    !Number.isInteger(companyPrefixLength) ||
    companyPrefixLength < 6 ||
    companyPrefixLength > 12
  ) {
    throw new EpcUnencodable("a GS1 company prefix is 6 to 12 digits");
  }
  return `urn:epc:id:sscc:${sscc18.slice(1, 1 + companyPrefixLength)}.${sscc18.slice(0, 1)}${sscc18.slice(1 + companyPrefixLength, 17)}`;
}

// ── The event, in CBV terms ──────────────────────────────────────────────────────────────────────

interface CbvShape {
  readonly action: "OBSERVE" | "DELETE";
  readonly bizStep: string;
  readonly disposition: string;
  /** Whether the event carries `owning_party` source and destination (an ownership transfer). */
  readonly transfer: boolean;
  /**
   * Whether the document carries an `ObjectEvent` for the packs. A unit closed or reopened (ADR-0555)
   * moves no pack anywhere: its document is its `AggregationEvent` alone.
   */
  readonly objectEvent: boolean;
}

/** A total map, so a new event kind is a compile error until it says how it is written. */
export const CBV_FOR_KIND: Readonly<Record<TrackTraceEventKind, CbvShape>> = Object.freeze({
  receive: {
    action: "OBSERVE",
    bizStep: "receiving",
    disposition: "active",
    transfer: false,
    objectEvent: true,
  },
  dispatch: {
    action: "OBSERVE",
    bizStep: "shipping",
    disposition: "in_transit",
    transfer: true,
    objectEvent: true,
  },
  // A customer return comes back into quarantine, not into saleable stock.
  return_receive: {
    action: "OBSERVE",
    bizStep: "receiving",
    disposition: "non_sellable_other",
    transfer: false,
    objectEvent: true,
  },
  return_dispatch: {
    action: "OBSERVE",
    bizStep: "returning",
    disposition: "returned",
    transfer: true,
    objectEvent: true,
  },
  decommission: {
    action: "DELETE",
    bizStep: "decommissioning",
    disposition: "inactive",
    transfer: false,
    objectEvent: true,
  },
  aggregate: {
    action: "OBSERVE",
    bizStep: "packing",
    disposition: "in_progress",
    transfer: false,
    objectEvent: false,
  },
  disaggregate: {
    action: "OBSERVE",
    bizStep: "unpacking",
    disposition: "in_progress",
    transfer: false,
    objectEvent: false,
  },
});

interface AggregationCbv {
  readonly action: "ADD" | "OBSERVE" | "DELETE";
  readonly bizStep: string;
  readonly disposition: string;
}

/**
 * How each event kind's cases and pallets are written, or null for a kind that carries none — a total
 * map, so the action a unit is reported with is decided once per kind (ADR-0555). Closing is the packing
 * (ADD); reopening the unpacking (DELETE); a receipt observes the supplier's packing (OBSERVE); a
 * dispatch carries ADD only for a unit loaded open, whose packing nothing reported.
 */
export const AGGREGATION_CBV_FOR_KIND: Readonly<
  Record<TrackTraceEventKind, AggregationCbv | null>
> = Object.freeze({
  receive: { action: "OBSERVE", bizStep: "receiving", disposition: "active" },
  dispatch: { action: "ADD", bizStep: "packing", disposition: "in_progress" },
  return_receive: null,
  return_dispatch: null,
  decommission: null,
  aggregate: { action: "ADD", bizStep: "packing", disposition: "in_progress" },
  disaggregate: { action: "DELETE", bizStep: "unpacking", disposition: "in_progress" },
});

/** A decommission's disposition by its reason, in CBV's own words. */
const DECOMMISSION_DISPOSITION: Readonly<Record<string, string>> = Object.freeze({
  destroyed: "destroyed",
  recalled: "recalled",
  sample: "dispensed",
  issued: "inactive",
  returned_to_supplier: "returned",
});

export interface EpcisMessage {
  readonly body: string;
  readonly contentType: string;
}

/** The inputs every builder shares, resolved once. */
interface Resolved {
  readonly eventId: string;
  readonly instanceId: string;
  readonly createdAt: string;
  readonly eventTime: string;
  readonly cbv: CbvShape;
  readonly disposition: string;
  readonly epcs: readonly string[];
  readonly readPoint: string;
  readonly self: string;
  readonly partnerGln: string | null;
  readonly partner: string | null;
  readonly senderGln: string;
  /** Each case and pallet as a parent and its children's EPCs, cases before their pallet. */
  readonly aggregations: readonly {
    readonly eventId: string;
    readonly parent: string;
    readonly children: readonly string[];
  }[];
  /** How those are written for this event's kind. */
  readonly aggregationCbv: AggregationCbv;
}

/** A deterministic EPCIS event id for the nth aggregation of an outbox event, as hex. */
function derivedEventHex(instanceId: string, n: number): string {
  return createHash("sha256")
    .update(`${instanceId}:aggregation:${String(n)}`)
    .digest("hex")
    .slice(0, 32);
}

/** The aggregation of a dispatch as EPCs, each pack matched to its SGTIN by its GTIN and serial. */
function aggregationEpcs(event: SupplyChainEvent, instanceId: string): Resolved["aggregations"] {
  const units: readonly SupplyChainAggregation[] = event.aggregations ?? [];
  if (units.length === 0) return [];
  const sgtinOf = new Map<string, string>();
  for (const p of event.packs) {
    if (p.companyPrefixLength === null)
      throw new EpcUnencodable("the product's GS1 company-prefix length is not on record");
    sgtinOf.set(
      aggregationPackKey(p.gtin, p.serial),
      sgtinUrn(p.gtin, p.companyPrefixLength, p.serial),
    );
  }
  const urnOf = new Map<string, string>();
  // A case the event names without reporting it as a unit of its own (a pallet closed over cases closed
  // earlier) carries its prefix length beside its SSCC.
  for (const ref of units.flatMap((u) => [u, ...(u.childUnits ?? [])])) {
    if (urnOf.has(ref.sscc)) continue;
    if (ref.companyPrefixLength === null)
      throw new EpcUnencodable(`the company-prefix length of unit ${ref.sscc} is not on record`);
    urnOf.set(ref.sscc, ssccUrn(ref.sscc, ref.companyPrefixLength));
  }
  return units.map((u, n) => {
    const packs = u.packKeys.map((k) => {
      const urn = sgtinOf.get(k);
      if (urn === undefined)
        throw new EpcUnencodable(`unit ${u.sscc} holds a pack this dispatch does not ship`);
      return urn;
    });
    const cases = u.childSsccs.map((c) => {
      const urn = urnOf.get(c);
      if (urn === undefined)
        throw new EpcUnencodable(
          `unit ${u.sscc} holds case ${c}, which this dispatch does not name`,
        );
      return urn;
    });
    return {
      eventId: derivedEventHex(instanceId, n),
      parent: urnOf.get(u.sscc) as string,
      children: [...cases, ...packs],
    };
  });
}

function resolve(
  event: SupplyChainEvent,
  eventId: string,
  senderGln: string,
  aggregate = true,
): Resolved {
  const loc = event.location;
  if (loc === null)
    throw new EpcUnencodable("the event's location has no GLN on record (TrackTraceLocation)");
  const cbv = CBV_FOR_KIND[event.kind];
  const partner = event.partner;
  if (cbv.transfer && partner === null)
    throw new EpcUnencodable("a dispatch names the partner's GLN (TrackTraceParty)");
  const epcs = event.packs.map((p: SupplyChainPack) => {
    if (p.companyPrefixLength === null)
      throw new EpcUnencodable("the product's GS1 company-prefix length is not on record");
    return sgtinUrn(p.gtin, p.companyPrefixLength, p.serial);
  });
  const instanceId = eventId.replace(/^tte_/, "");
  const aggregationCbv = AGGREGATION_CBV_FOR_KIND[event.kind];
  if (aggregate && aggregationCbv === null && (event.aggregations ?? []).length > 0) {
    throw new EpcUnencodable(`a ${event.kind} event carries no cases or pallets`);
  }
  if (aggregate && !cbv.objectEvent && (event.aggregations ?? []).length === 0) {
    throw new EpcUnencodable(`a ${event.kind} event names the case or pallet it is about`);
  }
  return {
    eventId,
    instanceId,
    createdAt: event.occurredAt,
    eventTime: event.occurredAt,
    cbv,
    disposition:
      event.kind === "decommission"
        ? (DECOMMISSION_DISPOSITION[event.decommissionReason ?? ""] ?? cbv.disposition)
        : cbv.disposition,
    epcs,
    readPoint: sglnUrn(loc.gln, loc.companyPrefixLength),
    self: loc.gln,
    partnerGln: partner?.gln ?? null,
    partner: partner === null ? null : sglnUrn(partner.gln, partner.companyPrefixLength),
    senderGln,
    aggregations: aggregate ? aggregationEpcs(event, instanceId) : [],
    aggregationCbv: aggregationCbv ?? {
      action: "ADD",
      bizStep: "packing",
      disposition: "in_progress",
    },
  };
}

function xml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** The bare EPCIS 1.2 document with its SBDH, as the EDA publishes it. */
export function buildEpcis12Xml(
  event: SupplyChainEvent,
  eventId: string,
  senderGln: string,
): EpcisMessage {
  const r = resolve(event, eventId, senderGln);
  const receiver = r.partnerGln ?? r.senderGln;
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<epcis:EPCISDocument schemaVersion="1.2" creationDate="${xml(r.createdAt)}"` +
      ' xmlns:sbdh="http://www.unece.org/cefact/namespaces/StandardBusinessDocumentHeader"' +
      ' xmlns:epcis="urn:epcglobal:epcis:xsd:1" xmlns:cbvmda="urn:epcglobal:cbv:mda">',
  );
  lines.push(
    "<EPCISHeader><sbdh:StandardBusinessDocumentHeader><sbdh:HeaderVersion>1.3</sbdh:HeaderVersion>",
  );
  lines.push(
    `<sbdh:Sender><sbdh:Identifier Authority="GS1">${xml(r.senderGln)}</sbdh:Identifier></sbdh:Sender>`,
  );
  lines.push(
    `<sbdh:Receiver><sbdh:Identifier Authority="GS1">${xml(receiver)}</sbdh:Identifier></sbdh:Receiver>`,
  );
  lines.push(
    "<sbdh:DocumentIdentification><sbdh:Standard>EPCGlobal</sbdh:Standard><sbdh:TypeVersion>1.0</sbdh:TypeVersion>" +
      `<sbdh:InstanceIdentifier>${xml(r.instanceId)}</sbdh:InstanceIdentifier><sbdh:Type>Events</sbdh:Type>` +
      `<sbdh:CreationDateAndTime>${xml(r.createdAt)}</sbdh:CreationDateAndTime></sbdh:DocumentIdentification>`,
  );
  lines.push("</sbdh:StandardBusinessDocumentHeader></EPCISHeader>");
  lines.push("<EPCISBody><EventList>");
  for (const agg of r.aggregations) {
    lines.push("<AggregationEvent>");
    lines.push(
      `<eventTime>${xml(r.eventTime)}</eventTime><eventTimeZoneOffset>+00:00</eventTimeZoneOffset>`,
    );
    lines.push(`<parentID>${xml(agg.parent)}</parentID>`);
    lines.push(
      `<childEPCs>${agg.children.map((e) => `<epc>${xml(e)}</epc>`).join("")}</childEPCs>`,
    );
    lines.push(
      `<action>${r.aggregationCbv.action}</action><bizStep>urn:epcglobal:cbv:bizstep:${r.aggregationCbv.bizStep}</bizStep>` +
        `<disposition>urn:epcglobal:cbv:disp:${r.aggregationCbv.disposition}</disposition>`,
    );
    lines.push(
      `<readPoint><id>${xml(r.readPoint)}</id></readPoint><bizLocation><id>${xml(r.readPoint)}</id></bizLocation>`,
    );
    lines.push("</AggregationEvent>");
  }
  if (!r.cbv.objectEvent) {
    lines.push("</EventList></EPCISBody></epcis:EPCISDocument>");
    return { body: lines.join("\n"), contentType: "application/xml" };
  }
  lines.push("<ObjectEvent>");
  lines.push(
    `<eventTime>${xml(r.eventTime)}</eventTime><eventTimeZoneOffset>+00:00</eventTimeZoneOffset>`,
  );
  lines.push(`<epcList>${r.epcs.map((e) => `<epc>${xml(e)}</epc>`).join("")}</epcList>`);
  lines.push(`<action>${r.cbv.action}</action>`);
  lines.push(`<bizStep>urn:epcglobal:cbv:bizstep:${r.cbv.bizStep}</bizStep>`);
  lines.push(`<disposition>urn:epcglobal:cbv:disp:${r.disposition}</disposition>`);
  lines.push(
    `<readPoint><id>${xml(r.readPoint)}</id></readPoint><bizLocation><id>${xml(r.readPoint)}</id></bizLocation>`,
  );
  if (event.reference !== null) {
    lines.push(
      `<bizTransactionList><bizTransaction type="urn:epcglobal:cbv:btt:desadv">${xml(event.reference)}</bizTransaction></bizTransactionList>`,
    );
  }
  if (r.cbv.transfer && r.partner !== null) {
    lines.push(
      "<extension>" +
        `<sourceList><source type="urn:epcglobal:cbv:sdt:owning_party">${xml(r.readPoint)}</source></sourceList>` +
        `<destinationList><destination type="urn:epcglobal:cbv:sdt:owning_party">${xml(r.partner)}</destination></destinationList>` +
        "</extension>",
    );
  }
  lines.push("</ObjectEvent></EventList></EPCISBody></epcis:EPCISDocument>");
  return { body: lines.join("\n"), contentType: "application/xml" };
}

/** The same event as an EPCIS 2.0 JSON-LD document (GS1 EPCIS 2.0.0). */
export function buildEpcis20JsonLd(
  event: SupplyChainEvent,
  eventId: string,
  senderGln: string,
): EpcisMessage {
  const r = resolve(event, eventId, senderGln);
  const objectEvent: Record<string, unknown> = {
    type: "ObjectEvent",
    eventID: `urn:uuid:${uuidFromHex(r.instanceId)}`,
    eventTime: r.eventTime,
    eventTimeZoneOffset: "+00:00",
    epcList: r.epcs,
    action: r.cbv.action,
    bizStep: r.cbv.bizStep,
    disposition: r.disposition,
    readPoint: { id: r.readPoint },
    bizLocation: { id: r.readPoint },
    ...(event.reference !== null
      ? {
          bizTransactionList: [
            {
              type: "desadv",
              bizTransaction: `urn:epcglobal:cbv:bt:${r.self}:${encodeURIComponent(event.reference)}`,
            },
          ],
        }
      : {}),
    ...(r.cbv.transfer && r.partner !== null
      ? {
          sourceList: [{ type: "owning_party", source: r.readPoint }],
          destinationList: [{ type: "owning_party", destination: r.partner }],
        }
      : {}),
  };
  const doc = {
    "@context": ["https://ref.gs1.org/standards/epcis/2.0.0/epcis-context.jsonld"],
    type: "EPCISDocument",
    schemaVersion: "2.0",
    creationDate: r.createdAt,
    epcisHeader: {
      sender: r.senderGln,
      receiver: r.partnerGln ?? r.senderGln,
      instanceIdentifier: r.instanceId,
    },
    epcisBody: {
      eventList: [
        ...r.aggregations.map((agg) => ({
          type: "AggregationEvent",
          eventID: `urn:uuid:${uuidFromHex(agg.eventId)}`,
          eventTime: r.eventTime,
          eventTimeZoneOffset: "+00:00",
          parentID: agg.parent,
          childEPCs: agg.children,
          action: r.aggregationCbv.action,
          bizStep: r.aggregationCbv.bizStep,
          disposition: r.aggregationCbv.disposition,
          readPoint: { id: r.readPoint },
          bizLocation: { id: r.readPoint },
        })),
        ...(r.cbv.objectEvent ? [objectEvent] : []),
      ],
    },
  };
  return { body: JSON.stringify(doc), contentType: "application/ld+json" };
}

function uuidFromHex(hex32: string): string {
  const h = hex32.padEnd(32, "0").slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * RSD's service for each event kind, by the integration guide's names; null where the guide names none
 * (packing and unpacking, which `AUTHORITY_REPORTS_KIND` therefore does not owe RSD — ADR-0555).
 */
export const RSD_SERVICE_FOR_KIND: Readonly<Record<TrackTraceEventKind, string | null>> =
  Object.freeze({
    receive: "AcceptService",
    return_receive: "AcceptService",
    dispatch: "DispatchService",
    return_dispatch: "ReturnService",
    decommission: "DeactivationService",
    aggregate: null,
    disaggregate: null,
  });

/**
 * The RSD operation's body (no envelope, no credential): one element per service, a product list of
 * GTIN, SN, BN and XD, and the counterparty's GLN where the act has one — and no SSCC: the guide's
 * services include none for aggregation, so a dispatch of loaded cases is reported pack by pack
 * (ADR-0549). A **reference shape** —
 * the element names follow the guide's vocabulary (GTIN, SN, BN, XD, GLN) and are not taken from the
 * WSDL, which SFDA issues only to registered stakeholders.
 */
export function buildRsdOperation(
  event: SupplyChainEvent,
  eventId: string,
  senderGln: string,
): EpcisMessage {
  const service = RSD_SERVICE_FOR_KIND[event.kind];
  if (service === null) throw new EpcUnencodable(`RSD's services carry no ${event.kind} event`);
  const r = resolve(event, eventId, senderGln, false);
  const lines: string[] = [];
  lines.push(
    `<${service}Request xmlns="urn:crossengin:reference:sfda-dtts" requestId="${xml(r.instanceId)}">`,
  );
  lines.push(`<FROMGLN>${xml(r.self)}</FROMGLN>`);
  if (r.partnerGln !== null && (event.kind === "dispatch" || event.kind === "return_dispatch"))
    lines.push(`<TOGLN>${xml(r.partnerGln)}</TOGLN>`);
  if (event.kind === "decommission")
    lines.push(
      `<DEACTIVATIONREASON>${xml(event.decommissionReason ?? "other")}</DEACTIVATIONREASON>`,
    );
  if (event.reference !== null)
    lines.push(`<DOCUMENTNUMBER>${xml(event.reference)}</DOCUMENTNUMBER>`);
  lines.push("<PRODUCTLIST>");
  for (const p of event.packs) {
    lines.push(
      `<PRODUCT><GTIN>${xml(p.gtin)}</GTIN><SN>${xml(p.serial)}</SN><BN>${xml(p.lotNumber)}</BN><XD>${xml(p.expiresOn ?? "")}</XD></PRODUCT>`,
    );
  }
  lines.push("</PRODUCTLIST>");
  lines.push(`</${service}Request>`);
  return { body: lines.join(""), contentType: "application/soap+xml" };
}

/** The payload builder for each authority: a total map. */
export const PAYLOAD_FOR_AUTHORITY: Readonly<
  Record<
    TrackTraceAuthority,
    (event: SupplyChainEvent, eventId: string, senderGln: string) => EpcisMessage
  >
> = Object.freeze({
  rsd: buildRsdOperation,
  tatmeen: buildEpcis20JsonLd,
  eda: buildEpcis12Xml,
});
